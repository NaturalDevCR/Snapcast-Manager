import { describe, expect, it } from 'vitest';
import { dbToY, freqToX, nudgeBand, plotRange, roundFreq, xToFreq, yToDb } from '../curveMath';
import type { EqBand } from '@shared/dsp';

const band = (over: Partial<EqBand> = {}): EqBand => ({ id: 'a', enabled: true, type: 'peaking', freq: 1000, gain: 0, q: 1, ...over });

describe('curveMath', () => {
  it('maps the log frequency axis both ways', () => {
    expect(freqToX(20, 1000)).toBe(0);
    expect(freqToX(20000, 1000)).toBe(1000);
    expect(freqToX(632.46, 1000)).toBeCloseTo(500, 0);
    expect(xToFreq(freqToX(1234, 700), 700)).toBeCloseTo(1234, 6);
  });

  it('maps dB to y with 0 dB in the middle and clamps', () => {
    expect(dbToY(0, 12, 200)).toBe(100);
    expect(dbToY(12, 12, 200)).toBe(0);
    expect(dbToY(40, 12, 200)).toBe(0);
    expect(yToDb(50, 12, 200)).toBe(6);
  });

  it('grows the plot range in 6 dB steps between 12 and 30', () => {
    expect(plotRange([])).toBe(12);
    expect(plotRange([3, -11])).toBe(12);
    expect(plotRange([14])).toBe(18);
    expect(plotRange([-60])).toBe(30);
  });

  it('keeps frequencies under Nyquist and rounds them', () => {
    expect(roundFreq(30000, 24000)).toBe(20000);
    expect(roundFreq(21000, 22050)).toBe(20000);
    expect(roundFreq(5, 24000)).toBe(10);
    expect(roundFreq(63.456, 24000)).toBe(63.5);
    expect(roundFreq(1234.6, 24000)).toBe(1235);
  });

  it('nudges a band by key', () => {
    expect(nudgeBand(band(), 'ArrowRight', false, 24000)).toEqual({ freq: 1059 });
    expect(nudgeBand(band(), 'ArrowLeft', true, 24000)).toEqual({ freq: 891 });
    expect(nudgeBand(band(), 'ArrowUp', false, 24000)).toEqual({ gain: 0.5 });
    expect(nudgeBand(band({ gain: 23.5 }), 'ArrowUp', true, 24000)).toEqual({ gain: 24 });
    expect(nudgeBand(band(), '+', false, 24000)).toEqual({ q: 1.1 });
    expect(nudgeBand(band(), '-', false, 24000)).toEqual({ q: 0.91 });
    expect(nudgeBand(band({ type: 'lowpass' }), 'ArrowUp', false, 24000)).toBeNull();
    expect(nudgeBand(band(), 'a', false, 24000)).toBeNull();
  });
});
