// Frequency response of the EQ and crossover, computed in the browser so the
// curve follows a dragged point at once instead of waiting on the server.
//
// Copy of server/src/dsp/response.ts, which stays the source of truth (the
// auto preamp written into CamillaDSP's config comes from there); keep the
// two identical. __tests__/responseMath.test.ts compares them on random
// settings and fails when they drift.

import type { DspSettings, EqBandType, ResponseResult } from '@shared/dsp';

type SectionType = EqBandType;

interface Section {
  type: SectionType;
  freq: number;
  gain: number;
  q: number;
}

interface Coefficients {
  b0: number;
  b1: number;
  b2: number;
  a0: number;
  a1: number;
  a2: number;
}

function coefficients(type: SectionType, freq: number, gain: number, q: number, fs: number): Coefficients {
  const w0 = (2 * Math.PI * freq) / fs;
  const cos = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * q);
  const A = Math.pow(10, gain / 40);
  const sqrtA2alpha = 2 * Math.sqrt(A) * alpha;

  switch (type) {
    case 'peaking':
      return { b0: 1 + alpha * A, b1: -2 * cos, b2: 1 - alpha * A, a0: 1 + alpha / A, a1: -2 * cos, a2: 1 - alpha / A };
    case 'lowshelf':
      return {
        b0: A * (A + 1 - (A - 1) * cos + sqrtA2alpha),
        b1: 2 * A * (A - 1 - (A + 1) * cos),
        b2: A * (A + 1 - (A - 1) * cos - sqrtA2alpha),
        a0: A + 1 + (A - 1) * cos + sqrtA2alpha,
        a1: -2 * (A - 1 + (A + 1) * cos),
        a2: A + 1 + (A - 1) * cos - sqrtA2alpha,
      };
    case 'highshelf':
      return {
        b0: A * (A + 1 + (A - 1) * cos + sqrtA2alpha),
        b1: -2 * A * (A - 1 + (A + 1) * cos),
        b2: A * (A + 1 + (A - 1) * cos - sqrtA2alpha),
        a0: A + 1 - (A - 1) * cos + sqrtA2alpha,
        a1: 2 * (A - 1 - (A + 1) * cos),
        a2: A + 1 - (A - 1) * cos - sqrtA2alpha,
      };
    case 'lowpass':
      return { b0: (1 - cos) / 2, b1: 1 - cos, b2: (1 - cos) / 2, a0: 1 + alpha, a1: -2 * cos, a2: 1 - alpha };
    case 'highpass':
      return { b0: (1 + cos) / 2, b1: -(1 + cos), b2: (1 + cos) / 2, a0: 1 + alpha, a1: -2 * cos, a2: 1 - alpha };
    case 'allpass':
      return { b0: 1 - alpha, b1: -2 * cos, b2: 1 + alpha, a0: 1 + alpha, a1: -2 * cos, a2: 1 - alpha };
    case 'notch':
      return { b0: 1, b1: -2 * cos, b2: 1, a0: 1 + alpha, a1: -2 * cos, a2: 1 - alpha };
  }
}

function sectionDb(c: Coefficients, f: number, fs: number): number {
  const w = (2 * Math.PI * f) / fs;
  const cos1 = Math.cos(w);
  const sin1 = Math.sin(w);
  const cos2 = Math.cos(2 * w);
  const sin2 = Math.sin(2 * w);
  const numRe = c.b0 + c.b1 * cos1 + c.b2 * cos2;
  const numIm = c.b1 * sin1 + c.b2 * sin2;
  const denRe = c.a0 + c.a1 * cos1 + c.a2 * cos2;
  const denIm = c.a1 * sin1 + c.a2 * sin2;
  const power = (numRe * numRe + numIm * numIm) / (denRe * denRe + denIm * denIm);
  // Floor at -300 dB so an exact notch does not produce -Infinity.
  return 10 * Math.log10(Math.max(power, 1e-30));
}

/** Magnitude in dB of one biquad at frequency `f`. */
export function biquadMagnitudeDb(
  type: SectionType,
  freq: number,
  gain: number,
  q: number,
  f: number,
  fs: number,
): number {
  return sectionDb(coefficients(type, freq, gain, q, fs), f, fs);
}

/** Q values of the second-order sections of a Butterworth filter of order `m`. */
function butterworthQs(m: number): number[] {
  if (m === 1) return [];
  const qs: number[] = [];
  for (let k = 1; k <= Math.floor(m / 2); k++) {
    qs.push(1 / (2 * Math.cos(((2 * k - 1) * Math.PI) / (2 * m))));
  }
  return qs;
}

/** Second-order sections of a Linkwitz-Riley filter of the given (even) order. */
function linkwitzRileySections(type: 'lowpass' | 'highpass', freq: number, order: number): Section[] {
  const m = order / 2;
  // LR2 is two identical first-order poles: one second-order section with Q 0.5.
  if (m === 1) return [{ type, freq, gain: 0, q: 0.5 }];
  const half = butterworthQs(m).map(q => ({ type, freq, gain: 0, q }));
  return [...half, ...half];
}

function sections(settings: DspSettings): Section[] {
  const out: Section[] = settings.eq
    .filter(b => b.enabled)
    .map(b => ({ type: b.type, freq: b.freq, gain: b.gain, q: b.q }));
  const { highpass, lowpass } = settings.crossover;
  if (highpass.enabled) out.push(...linkwitzRileySections('highpass', highpass.freq, highpass.order));
  if (lowpass.enabled) out.push(...linkwitzRileySections('lowpass', lowpass.freq, lowpass.order));
  return out;
}

function totalDb(coeffs: Coefficients[], f: number, fs: number): number {
  let db = 0;
  for (const c of coeffs) db += sectionDb(c, f, fs);
  return db;
}

function compile(settings: DspSettings): Coefficients[] {
  return sections(settings).map(s => coefficients(s.type, s.freq, s.gain, s.q, settings.samplerate));
}

/** Combined EQ + crossover magnitude in dB at one frequency. */
export function magnitudeAt(settings: DspSettings, f: number): number {
  return totalDb(compile(settings), f, settings.samplerate);
}

function logGrid(points: number, from = 20, to = 20000): number[] {
  const ratio = Math.log(to / from);
  return Array.from({ length: points }, (_, i) => from * Math.exp((ratio * i) / (points - 1)));
}

function peakDb(settings: DspSettings, coeffs: Coefficients[]): number {
  // The grid alone can step over the top of a narrow boost, so each band's own
  // frequency is evaluated too.
  const probes = [...logGrid(512), ...settings.eq.filter(b => b.enabled).map(b => b.freq)];
  let peak = -Infinity;
  for (const f of probes) {
    if (f < 20 || f > 20000) continue;
    peak = Math.max(peak, totalDb(coeffs, f, settings.samplerate));
  }
  return peak === -Infinity ? 0 : peak;
}

function preampFromPeak(peak: number): number {
  if (peak <= 1e-9) return 0;
  // Round away from zero so the preamp always covers the whole boost.
  return -Math.ceil(Math.round(peak * 1e6) / 1e5) / 10;
}

/** Preamp in dB that keeps the loudest point of the curve at or below 0 dB. */
export function autoPreampDb(settings: DspSettings): number {
  return preampFromPeak(peakDb(settings, compile(settings)));
}

/** Curve for the editor, plus its peak and the matching auto preamp. */
export function computeResponse(settings: DspSettings, points = 256): ResponseResult {
  const coeffs = compile(settings);
  const peak = peakDb(settings, coeffs);
  return {
    points: logGrid(points).map(f => ({ f, db: totalDb(coeffs, f, settings.samplerate) })),
    peakDb: peak,
    autoPreampDb: preampFromPeak(peak),
  };
}


const BAND_TYPES = new Set(['peaking', 'lowshelf', 'highshelf', 'lowpass', 'highpass', 'notch', 'allpass']);

function usableFreq(f: unknown, nyquist: number): boolean {
  return typeof f === 'number' && Number.isFinite(f) && f > 0 && f < nyquist;
}

/**
 * computeResponse() for a draft that may be mid-edit (an emptied field, a
 * frequency above Nyquist): bands and crossover sides the server would
 * reject are left out instead of turning the whole curve into NaN.
 */
export function previewResponse(settings: DspSettings): ResponseResult {
  const nyquist = settings.samplerate / 2;
  const eq = settings.eq.filter(
    b =>
      BAND_TYPES.has(b.type) &&
      usableFreq(b.freq, nyquist) &&
      typeof b.gain === 'number' &&
      Number.isFinite(b.gain) &&
      typeof b.q === 'number' &&
      Number.isFinite(b.q) &&
      b.q > 0,
  );
  const side = (s: DspSettings['crossover']['highpass']) => ({ ...s, enabled: s.enabled && usableFreq(s.freq, nyquist) });
  return computeResponse({
    ...settings,
    eq,
    crossover: { highpass: side(settings.crossover.highpass), lowpass: side(settings.crossover.lowpass) },
  });
}
