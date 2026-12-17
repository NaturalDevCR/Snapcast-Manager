// Pure geometry for ResponseCurve.vue: a log frequency axis (20 Hz–20 kHz)
// and a linear dB axis, plus the rules for nudging a band by hand.

import type { EqBand, EqBandType } from '@shared/dsp';

export const F_MIN = 20;
export const F_MAX = 20000;

export const GAIN_MIN = -24;
export const GAIN_MAX = 24;
export const Q_MIN = 0.1;
export const Q_MAX = 20;
export const FREQ_MIN = 10;

const LOG_MIN = Math.log10(F_MIN);
const LOG_SPAN = Math.log10(F_MAX) - LOG_MIN;

/** Types whose gain field means something; the others are drawn on 0 dB. */
export function bandHasGain(type: EqBandType): boolean {
  return type === 'peaking' || type === 'lowshelf' || type === 'highshelf';
}

export function freqToX(f: number, width: number): number {
  const clamped = Math.min(F_MAX, Math.max(F_MIN, f));
  return ((Math.log10(clamped) - LOG_MIN) / LOG_SPAN) * width;
}

export function xToFreq(x: number, width: number): number {
  const ratio = Math.min(1, Math.max(0, x / width));
  return 10 ** (LOG_MIN + ratio * LOG_SPAN);
}

export function dbToY(db: number, rangeDb: number, height: number): number {
  const clamped = Math.min(rangeDb, Math.max(-rangeDb, db));
  return ((rangeDb - clamped) / (2 * rangeDb)) * height;
}

export function yToDb(y: number, rangeDb: number, height: number): number {
  const ratio = Math.min(1, Math.max(0, y / height));
  return rangeDb - ratio * 2 * rangeDb;
}

/** ±dB span of the plot: at least 12, grown in 6 dB steps to fit the curve, at most 30. */
export function plotRange(values: number[]): number {
  const maxAbs = values.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
  return Math.min(30, Math.max(12, Math.ceil((maxAbs + 1) / 6) * 6));
}

export function roundFreq(f: number, nyquist: number): number {
  const max = Math.min(F_MAX, nyquist - 1);
  const v = Math.min(max, Math.max(FREQ_MIN, f));
  return v < 100 ? Math.round(v * 10) / 10 : Math.round(v);
}

export function roundGain(g: number): number {
  return Math.round(Math.min(GAIN_MAX, Math.max(GAIN_MIN, g)) * 10) / 10;
}

export function roundQ(q: number): number {
  return Math.round(Math.min(Q_MAX, Math.max(Q_MIN, q)) * 100) / 100;
}

export type NudgeKey = 'ArrowLeft' | 'ArrowRight' | 'ArrowUp' | 'ArrowDown' | '+' | '=' | '-' | '_';

/**
 * The change one key press makes to a band: left/right move a semitone
 * (a twelfth of an octave, a sixth with Shift), up/down move 0.5 dB (2 dB
 * with Shift), + and − widen or narrow Q by 10 %. Null for other keys.
 */
export function nudgeBand(band: EqBand, key: string, shift: boolean, nyquist: number): Partial<EqBand> | null {
  switch (key) {
    case 'ArrowLeft':
    case 'ArrowRight': {
      const step = (shift ? 2 : 1) / 12;
      const dir = key === 'ArrowRight' ? 1 : -1;
      return { freq: roundFreq(band.freq * 2 ** (dir * step), nyquist) };
    }
    case 'ArrowUp':
    case 'ArrowDown': {
      if (!bandHasGain(band.type)) return null;
      const step = shift ? 2 : 0.5;
      return { gain: roundGain(band.gain + (key === 'ArrowUp' ? step : -step)) };
    }
    case '+':
    case '=':
      return { q: roundQ(band.q * 1.1) };
    case '-':
    case '_':
      return { q: roundQ(band.q / 1.1) };
    default:
      return null;
  }
}

/** Grid lines for the frequency axis, with labels on the decades and a few landmarks. */
export const FREQ_GRID: { f: number; label?: string }[] = [
  { f: 20, label: '20' },
  { f: 30 },
  { f: 40 },
  { f: 50, label: '50' },
  { f: 60 },
  { f: 70 },
  { f: 80 },
  { f: 90 },
  { f: 100, label: '100' },
  { f: 200, label: '200' },
  { f: 300 },
  { f: 400 },
  { f: 500, label: '500' },
  { f: 600 },
  { f: 700 },
  { f: 800 },
  { f: 900 },
  { f: 1000, label: '1k' },
  { f: 2000, label: '2k' },
  { f: 3000 },
  { f: 4000 },
  { f: 5000, label: '5k' },
  { f: 6000 },
  { f: 7000 },
  { f: 8000 },
  { f: 9000 },
  { f: 10000, label: '10k' },
  { f: 20000, label: '20k' },
];
