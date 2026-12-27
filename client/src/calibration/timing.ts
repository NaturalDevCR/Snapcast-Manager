import { binAt, frequencies, powerAt } from './response';

export interface Complex {
  re: number;
  im: number;
}
export interface TimedTake {
  combined: Complex[];
  individual: Record<string, Complex[]>;
}

// Detect the two high-frequency chirps, never the peak of a subwoofer's
// delayed impulse response. Coarse search at 8 kHz, refine at 48 kHz.
function findMarker(x: Float32Array, y: Float32Array, from: number, to: number) {
  function search(start: number, end: number, step: number) {
    let peak = -1,
      score = 0,
      ref = 0;
    for (let j = 0; j < y.length; j += step) ref += y[j]! ** 2;
    for (let i = Math.max(0, start); i <= Math.min(end, x.length - y.length); i += step) {
      let dot = 0,
        power = 0;
      for (let j = 0; j < y.length; j += step) {
        const s = x[i + j]!;
        dot += s * y[j]!;
        power += s * s;
      }
      const match = dot / Math.sqrt(ref * power + 1e-24);
      if (Math.abs(match) > Math.abs(score)) {
        peak = i;
        score = match;
      }
    }
    return { peak, score };
  }
  const rough = search(from, to, 6);
  const fine = search(rough.peak - 12, rough.peak + 12, 1);
  if (Math.abs(fine.score) < 0.18) throw Error('badTiming');
  return fine;
}

export function timedSpectrum(
  samples: Float32Array,
  reference: Float32Array,
  marker: Float32Array,
  sweepOffset: number,
  markerSpacing: number,
) {
  if (samples.some((s) => Math.abs(s) >= 0.99)) throw Error('clipped');
  const margin = Math.ceil(markerSpacing * 0.0005);
  const first = findMarker(
    samples,
    marker,
    0,
    samples.length - markerSpacing - marker.length + margin,
  );
  const expected = first.peak + markerSpacing;
  const last = findMarker(samples, marker, expected - margin, expected + margin);
  const scale = (last.peak - first.peak) / markerSpacing;
  if (last.score * first.score <= 0 || Math.abs(scale - 1) > 0.0004) throw Error('badTiming');
  // Resample to a common playback clock, retaining the acoustic delay.
  const window = new Float32Array(reference.length + 48000);
  for (let i = 0; i < window.length; i++) {
    const position = first.peak + (sweepOffset + i - 14400) * scale;
    const index = Math.floor(position);
    if (index < 0 || index + 1 >= samples.length) throw Error('badTiming');
    window[i] = samples[index]! + (samples[index + 1]! - samples[index]!) * (position - index);
  }
  const noise = window.subarray(0, 9600);
  const rms = (a: Float32Array) => Math.sqrt(a.reduce((sum, x) => sum + x * x, 0) / a.length);
  if (rms(window) < Math.max(1e-6, rms(noise) * 4)) throw Error('noise');
  return frequencies.map((hz) => {
    const { re, im } = binAt(window, hz);
    const amplitude = Math.sqrt(powerAt(reference, hz));
    return { re: re / amplitude, im: im / amplitude };
  });
}
