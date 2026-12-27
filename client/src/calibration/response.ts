import type { EqBand } from '@shared/dsp';
import { biquadMagnitudeDb } from '../components/dsp/responseMath';

const rate = 48000;
export const frequencies = Array.from({ length: 81 }, (_, i) => 32 * 2 ** (i / 24));

// Only coarse timing is needed. Average down to 1 kHz for the delay search.
function coarse(samples: Float32Array) {
  const reduced = new Float64Array(Math.floor(samples.length / 48));
  for (let i = 0; i < reduced.length; i++) {
    let sum = 0;
    for (let j = 0; j < 48; j++) sum += samples[i * 48 + j]!;
    reduced[i] = sum / 48;
  }
  return reduced;
}
function energy(samples: Float64Array) {
  return samples.reduce((s, v) => s + v * v, 0);
}
function locate(samples: Float32Array, reference: Float32Array) {
  const x = coarse(samples),
    y = coarse(reference);
  let best = 0,
    start = -1;
  const power = energy(y);
  let windowPower = energy(x.subarray(0, y.length));
  for (let i = 0; i + y.length <= x.length; i++) {
    let dot = 0;
    for (let j = 0; j < y.length; j++) dot += y[j]! * x[i + j]!;
    const score = windowPower > 0 ? Math.abs(dot) / Math.sqrt(power * windowPower) : 0;
    if (score > best) {
      best = score;
      start = i;
    }
    windowPower += (x[i + y.length] ?? 0) ** 2 - x[i]! ** 2;
  }
  if (best < 0.16 || start < 350 || start + y.length + 600 > x.length) throw Error('silent');
  const noise = energy(x.subarray(start - 350, start - 100)) / 250;
  if (energy(x.subarray(start, start + y.length)) / y.length < noise * 10) throw Error('noise');
  return start * 48;
}

// Evaluate just the needed DFT bins (Goertzel). Divide powers to remove
// the sweep slope. The recorded window includes the room decay.
export function binAt(x: Float32Array, f: number) {
  const w = (2 * Math.PI * f) / rate;
  const k = 2 * Math.cos(w);
  let prev = 0,
    older = 0;
  for (let i = 0; i < x.length; i++) {
    const next = x[i]! + k * prev - older;
    older = prev;
    prev = next;
  }
  // Goertzel's phase origin is the end of the window. The alignment
  // analyzer uses exactly the same window length for every recording.
  return { re: prev - Math.cos(w) * older, im: Math.sin(w) * older };
}
export function powerAt(x: Float32Array, f: number) {
  const { re, im } = binAt(x, f);
  return Math.max(1e-12, re * re + im * im);
}
export function analyze(samples: Float32Array, reference: Float32Array) {
  const start = locate(samples, reference);
  const window = samples.subarray(start - 4800, start + reference.length + 28800);
  if (window.some((v) => Math.abs(v) >= 0.99)) throw Error('clipped');
  const raw = frequencies.map((f) => powerAt(window, f) / powerAt(reference, f));
  return raw.map((_, i) => {
    const nearby = raw.slice(Math.max(0, i - 2), i + 3);
    return 10 * Math.log10(nearby.reduce((sum, v) => sum + v, 0) / nearby.length);
  });
}
type Estimate = (number | null)[];

export function averageResponse(curves: number[][]) {
  return frequencies.map(
    (_, i) =>
      10 * Math.log10(curves.reduce((sum, c) => sum + 10 ** (c[i]! / 10), 0) / curves.length),
  );
}

export function relativeResponse(curves: number[][], estimate?: Estimate) {
  const average = averageResponse(curves);
  const supported = average.filter((_, i) => estimate?.[i] !== null);
  const reference = supported.length ? supported : [...average];
  const median = reference.sort((a, b) => a - b)[Math.floor(reference.length / 2)]!;
  return average.map((v) => v - median);
}

// In individual mode only cut a zone's own resonances where the real acoustic
// sum also has excess energy. A cancellation at the seat must not trigger EQ.
export function propose(
  curves: number[][],
  combined?: number[],
  sampleRate = rate,
  estimate?: Estimate,
  reflections = true,
) {
  if (!curves.length) return null;
  const measured = relativeResponse(curves, estimate);
  let predicted = measured.slice();
  const bands: EqBand[] = [];
  for (let n = 0; n < 5; n++) {
    let peak = 0;
    let bestCut = 0;
    for (let i = 2; i < predicted.length - 2; i++) {
      const f = frequencies[i]!;
      const ratio = estimate?.[i];
      if (ratio === null) continue;
      if (combined && combined[i]! < 2) continue;
      const value = predicted[i]!;
      if (value < 3) continue;
      if (value < predicted[i - 1]! || value < predicted[i + 1]!) continue;
      if (bands.some((b) => Math.abs(Math.log2(f / b.freq)) < 0.32)) continue;
      // Only attenuate measured peaks. Reflections can reduce the usual
      // 70% cut towards 40% if the geometry suggests cancellation.
      const strength =
        !reflections || ratio === undefined ? 0.7 : 0.4 + (0.3 * ratio) / (1 + ratio);
      const cut = Math.min(value, combined?.[i] ?? Infinity) * strength;
      if (cut <= bestCut) continue;
      bestCut = cut;
      peak = i;
    }
    if (!peak) break;
    const freq = Math.round(frequencies[peak]!);
    const gain = -Math.min(6, Math.round(bestCut * 10) / 10);
    const q = 4;
    bands.push({ id: 'room-' + freq, enabled: true, type: 'peaking', freq, gain, q });
    predicted = predicted.map(
      (v, i) => v + biquadMagnitudeDb('peaking', freq, gain, q, frequencies[i]!, sampleRate),
    );
  }
  return { bands, measured, predicted };
}
