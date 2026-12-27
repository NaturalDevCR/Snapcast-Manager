import { describe, expect, it } from 'vitest';
import type { DspSettings, EqBand, EqBandType } from '@shared/dsp';
import { computeResponse, previewResponse } from '../responseMath';
import serverSource from '../../../../../server/src/dsp/response.ts?raw';
import clientSource from '../responseMath.ts?raw';

// server/src/dsp/response.ts is the source of truth; this copy must be
// the same code after its header comment.

const TYPES: EqBandType[] = ['peaking', 'lowshelf', 'highshelf', 'lowpass', 'highpass', 'notch', 'allpass'];

function base(): DspSettings {
  return {
    channelMode: 'stereo',
    preampMode: 'auto',
    preampDb: 0,
    eq: [],
    crossover: { highpass: { enabled: false, freq: 80, order: 4 }, lowpass: { enabled: false, freq: 80, order: 4 } },
    channels: [
      { trimDb: 0, delayMs: 0, invert: false, mute: false },
      { trimDb: 0, delayMs: 0, invert: false, mute: false },
    ],
    limiter: { enabled: true, clipLimitDb: -0.5, softClip: false },
    samplerate: 48000,
    chunksize: 1024,
    latencyOffsetMs: 0,
  };
}

// Small deterministic PRNG so a failure is reproducible.
function rng(seed: number) {
  return () => ((seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296);
}

function randomSettings(next: () => number): DspSettings {
  const s = base();
  s.samplerate = ([44100, 48000, 96000] as const)[Math.floor(next() * 3)]!;
  const n = Math.floor(next() * 8);
  for (let i = 0; i < n; i++) {
    const band: EqBand = {
      id: `b${i}`,
      enabled: next() > 0.15,
      type: TYPES[Math.floor(next() * TYPES.length)]!,
      freq: Math.round(20 * Math.pow(1000, next())),
      gain: Math.round((next() * 48 - 24) * 10) / 10,
      q: Math.round((0.1 + next() * 10) * 100) / 100,
    };
    s.eq.push(band);
  }
  const orders = [2, 4, 8] as const;
  s.crossover.highpass = { enabled: next() > 0.6, freq: Math.round(30 + next() * 200), order: orders[Math.floor(next() * 3)]! };
  s.crossover.lowpass = { enabled: next() > 0.6, freq: Math.round(60 + next() * 2000), order: orders[Math.floor(next() * 3)]! };
  return s;
}

describe('responseMath', () => {
  it('is the server computation, word for word', () => {
    const code = (text: string) => text.slice(text.indexOf('import type'));
    const server = code(serverSource);
    expect(server.length).toBeGreaterThan(1000);
    expect(code(clientSource).startsWith(server)).toBe(true);
  });

  it('gives finite curves on random settings', () => {
    const next = rng(42);
    for (let i = 0; i < 60; i++) {
      const r = computeResponse(randomSettings(next), 64);
      expect(r.points.every(p => Number.isFinite(p.db))).toBe(true);
      expect(Number.isFinite(r.autoPreampDb)).toBe(true);
    }
  });

  it('a +6 dB peak at 1 kHz reads +6 dB there and asks for a -6 dB preamp', () => {
    const s = base();
    s.eq = [{ id: 'a', enabled: true, type: 'peaking', freq: 1000, gain: 6, q: 1 }];
    const r = computeResponse(s, 256);
    expect(r.peakDb).toBeCloseTo(6, 3);
    expect(r.autoPreampDb).toBe(-6);
  });

  it('preview leaves out bands that are mid-edit instead of returning NaN', () => {
    const s = base();
    s.eq = [
      { id: 'a', enabled: true, type: 'peaking', freq: 100, gain: -5, q: 2 },
      { id: 'b', enabled: true, type: 'peaking', freq: 1000, gain: 3, q: 0 },
      { id: 'c', enabled: true, type: 'peaking', freq: 30000, gain: 3, q: 1 },
      { id: 'd', enabled: true, type: 'peaking', freq: Number.NaN, gain: 3, q: 1 },
    ];
    s.crossover.highpass = { enabled: true, freq: 0, order: 4 };
    const r = previewResponse(s);
    expect(r.points.every(p => Number.isFinite(p.db))).toBe(true);
    const only = { ...base(), eq: [s.eq[0]!] };
    expect(r).toEqual(computeResponse(only));
  });
});
