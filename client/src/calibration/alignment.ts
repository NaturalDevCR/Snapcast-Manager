import type { DspSettings } from '@shared/dsp';
import type { AlignmentChange } from '@shared/roomCalibration';
import { frequencies } from './response';
import type { Complex, TimedTake } from './timing';

export interface Output {
  id: string;
  settings: DspSettings;
  sub: boolean;
}
type Rotation = { delayMs: number; flip: boolean; allpass?: { freq: number; q: number } };
const power = (x: Complex) => x.re ** 2 + x.im ** 2;
function sum(values: Complex[]) {
  return values.reduce((a, b) => ({ re: a.re + b.re, im: a.im + b.im }), { re: 0, im: 0 });
}
function rotate(x: Complex, angle: number): Complex {
  const c = Math.cos(angle),
    s = Math.sin(angle);
  return { re: x.re * c - x.im * s, im: x.re * s + x.im * c };
}

// RBJ second-order all-pass. The numerator is the reversed denominator.
export function phaseAt(hz: number, sampleRate: number, change: Rotation) {
  let angle = (change.flip ? Math.PI : 0) - (2 * Math.PI * hz * change.delayMs) / 1000;
  if (change.allpass) {
    const w = (2 * Math.PI * hz) / sampleRate;
    const w0 = (2 * Math.PI * change.allpass.freq) / sampleRate;
    angle -=
      2 *
      Math.atan2((Math.sin(w0) * Math.sin(w)) / (2 * change.allpass.q), Math.cos(w) - Math.cos(w0));
  }
  return angle;
}

function crossover(output: Output, mains: Output[], override?: number) {
  if (override !== undefined) return override;
  const lp = output.settings.crossover.lowpass;
  if (lp.enabled) return lp.freq;
  const high = mains.map((m) => m.settings.crossover.highpass).filter((v) => v.enabled);
  return high.length && high.every((v) => v.freq === high[0]!.freq) ? high[0]!.freq : 0;
}

interface SeatBin {
  hz: number;
  main: Complex;
  sub: Complex;
}

// Absolute angle in [0°, 180°] avoids averaging e.g. +179° and -179° to zero.
// Use the same usable frequency bins and seats on both sides of the comparison.
function meanPhaseError(rows: SeatBin[], sampleRate: number, change: Rotation) {
  let radians = 0;
  for (const { hz, main, sub } of rows) {
    const s = rotate(sub, phaseAt(hz, sampleRate, change));
    radians += Math.abs(
      Math.atan2(main.re * s.im - main.im * s.re, main.re * s.re + main.im * s.im),
    );
  }
  return Math.round((radians * 180) / (Math.PI * rows.length));
}

// Compare phase over an octave centred on the acoustic crossover. Normalize
// by each pair's energy to avoid optimizing for just the loudest room mode.
function score(rows: SeatBin[], sampleRate: number, change: Rotation) {
  let total = 0;
  for (const { hz, main, sub } of rows) {
    const s = rotate(sub, phaseAt(hz, sampleRate, change));
    total += (2 * (main.re * s.re + main.im * s.im)) / (power(main) + power(s));
  }
  return total / rows.length;
}

const unchanged: Rotation = { delayMs: 0, flip: false };
function optimize(rows: SeatBin[], settings: DspSettings, center: number) {
  const evaluate = (change: Rotation) => score(rows, settings.samplerate, change);
  const before = evaluate(unchanged);
  let best: Rotation = unchanged,
    rank = before;
  function search(allpass?: Rotation['allpass']) {
    for (let step = -200; step <= 200; step++) {
      const delayMs = step / 10;
      const trial = { delayMs, flip: false, allpass };
      const value = evaluate(trial);
      const merit = Math.abs(value) - 0.002 * Math.abs(delayMs) - (allpass ? 0.05 : 0);
      if (merit > rank) {
        rank = merit;
        best = { ...trial, flip: value < 0 };
      }
    }
  }
  search();
  if (settings.eq.length < 20 && !settings.eq.some((b) => b.enabled && b.type === 'allpass')) {
    for (const factor of [0.7, 0.85, 1, 1.2, 1.4]) {
      const freq = Math.round(center * factor);
      if (freq < 32 || freq > 325) continue;
      for (const q of [0.5, 0.707, 1, 1.4, 2]) search({ freq, q });
    }
  }
  return rank > before + 0.035 ? best : unchanged;
}

export function align(outputs: Output[], takes: TimedTake[], override?: number) {
  const mains = outputs.filter((o) => !o.sub);
  const subs = outputs.filter((o) => o.sub);
  if (!mains.length || !subs.length || !takes.length) return { error: 'chooseSubs' } as const;
  const centers = subs.map((s) => crossover(s, mains, override));
  if (centers.some((f) => !Number.isFinite(f) || f < 45 || f > 225))
    return { error: 'needCross' } as const;
  const near = (f: number, center: number) => Math.abs(Math.log2(f / center)) <= 0.5;
  const selected = frequencies
    .map((hz, i) => ({ hz, i }))
    .filter(({ hz }) => centers.some((f) => near(hz, f)));
  const read = (take: TimedTake, id: string, i: number) => take.individual[id]![i]!;
  // Check each crossover independently. A loud band must not mask a clock
  // slip, moved microphone or isolation failure in another sub's passband.
  for (const center of new Set(centers)) {
    for (const take of takes) {
      let residual = 0,
        energy = 0;
      for (const { hz, i } of selected) {
        if (!near(hz, center)) continue;
        const parts = outputs.map((o) => read(take, o.id, i));
        const actual = take.combined[i]!,
          predicted = sum(parts);
        residual += power({ re: actual.re - predicted.re, im: actual.im - predicted.im });
        energy += parts.reduce((a, b) => a + power(b), 0);
      }
      if (!(energy > 0 && residual / energy < 0.06)) return { error: 'inconsistent' } as const;
    }
  }
  const rotations = new Map<string, Rotation>();
  const phaseErrors = new Map<string, { center: number; measured: number; predicted: number }>();
  for (const [index, sub] of subs.entries()) {
    const center = centers[index]!;
    const rows: SeatBin[] = [];
    for (const take of takes) {
      const bins = selected
        .filter(({ hz }) => near(hz, center))
        .map(({ hz, i }) => ({
          hz,
          main: sum(mains.map((o) => read(take, o.id, i))),
          sub: read(take, sub.id, i),
        }));
      const peak = Math.max(...bins.map((b) => power(b.main) + power(b.sub)));
      const usable = bins.filter((b) => {
        const a = power(b.main),
          s = power(b.sub);
        return a + s > peak * 0.01 && Math.min(a, s) > Math.max(a, s) * 0.025;
      });
      if (usable.length < 10 || usable.at(-1)!.hz / usable[0]!.hz < 1.4)
        return { error: 'noOverlap' } as const;
      rows.push(...usable);
    }
    const rotation = optimize(rows, sub.settings, center);
    rotations.set(sub.id, rotation);
    phaseErrors.set(sub.id, {
      center,
      measured: meanPhaseError(rows, sub.settings.samplerate, unchanged),
      predicted: meanPhaseError(rows, sub.settings.samplerate, rotation),
    });
  }

  // Negative relative delay means the sub arrives late. Delay the other
  // outputs by a common amount so all hardware delays stay non-negative.
  const shift = -Math.min(0, ...Array.from(rotations.values(), (r) => r.delayMs));
  const changes = new Map<string, AlignmentChange>();
  for (const output of outputs) {
    const r = rotations.get(output.id) ?? unchanged;
    const delayMs = Math.round((r.delayMs + shift) * 10) / 10;
    if (output.settings.channels.some((c) => c.delayMs + delayMs > 500))
      return { error: 'delayLimit' } as const;
    if (delayMs || r.flip || r.allpass)
      changes.set(output.id, {
        delayMs,
        flip: r.flip,
        allpass: r.allpass ? { ...r.allpass, id: 'room-phase' } : undefined,
      });
  }
  if (!changes.size) return { error: 'aligned' } as const;
  // Validate the full coherent sum, including interactions among multiple
  // sub outputs. Refuse a trade-off that materially hurts another seat.
  const seatGains: number[] = [];
  for (const take of takes) {
    let before = 0,
      after = 0;
    for (const { hz, i } of selected) {
      const initial = outputs.map((o) => read(take, o.id, i));
      const corrected = outputs.map((o, j) =>
        rotate(initial[j]!, phaseAt(hz, o.settings.samplerate, changes.get(o.id) ?? unchanged)),
      );
      before += power(sum(initial));
      after += power(sum(corrected));
    }
    const db = 10 * Math.log10((after + 1e-18) / (before + 1e-18));
    if (!Number.isFinite(db) || db < -0.5) return { error: 'seatConflict' } as const;
    seatGains.push(db);
  }
  const gain = seatGains.reduce((total, db) => total + db, 0) / seatGains.length;
  if (gain < 0.2) return { error: 'aligned' } as const;
  return { changes, phaseErrors, gain, seatGains } as const;
}
