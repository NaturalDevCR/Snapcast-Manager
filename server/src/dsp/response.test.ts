import { test } from 'node:test';
import assert from 'node:assert/strict';
import { biquadMagnitudeDb, computeResponse, autoPreampDb, magnitudeAt } from './response';
import { defaultDspSettings } from './defaults';
import type { DspSettings, EqBand } from '@shared/dsp';

const FS = 48000;

function band(partial: Partial<EqBand>): EqBand {
  return { id: 'b', enabled: true, type: 'peaking', freq: 1000, gain: 6, q: 1, ...partial };
}

function withEq(eq: EqBand[], extra: Partial<DspSettings> = {}): DspSettings {
  return { ...defaultDspSettings(), eq, ...extra };
}

test('peaking filter reaches its gain at its own frequency', () => {
  assert.ok(Math.abs(biquadMagnitudeDb('peaking', 1000, 6, 1, 1000, FS) - 6) < 0.05);
  assert.ok(Math.abs(biquadMagnitudeDb('peaking', 250, -9, 4, 250, FS) + 9) < 0.05);
});

test('peaking filter is flat far from its frequency', () => {
  assert.ok(Math.abs(biquadMagnitudeDb('peaking', 1000, 6, 4, 20, FS)) < 0.05);
  assert.ok(Math.abs(biquadMagnitudeDb('peaking', 1000, 6, 4, 18000, FS)) < 0.1);
});

test('low shelf boosts the bass by its gain and leaves the treble alone', () => {
  assert.ok(Math.abs(biquadMagnitudeDb('lowshelf', 200, 8, 0.7071, 20, FS) - 8) < 0.2);
  assert.ok(Math.abs(biquadMagnitudeDb('lowshelf', 200, 8, 0.7071, 10000, FS)) < 0.1);
});

test('high shelf boosts the treble by its gain', () => {
  assert.ok(Math.abs(biquadMagnitudeDb('highshelf', 4000, -5, 0.7071, 19000, FS) + 5) < 0.3);
  assert.ok(Math.abs(biquadMagnitudeDb('highshelf', 4000, -5, 0.7071, 50, FS)) < 0.05);
});

test('second-order low-pass with Butterworth Q is -3 dB at cutoff', () => {
  assert.ok(Math.abs(biquadMagnitudeDb('lowpass', 1000, 0, Math.SQRT1_2, 1000, FS) + 3.01) < 0.05);
});

test('notch removes its frequency', () => {
  assert.ok(biquadMagnitudeDb('notch', 1000, 0, 5, 1000, FS) < -60);
});

test('Linkwitz-Riley crossovers of every order are -6.02 dB at the crossover frequency', () => {
  for (const order of [2, 4, 8] as const) {
    const hp = withEq([], {
      crossover: {
        highpass: { enabled: true, freq: 80, order },
        lowpass: { enabled: false, freq: 80, order: 4 },
      },
    });
    assert.ok(Math.abs(magnitudeAt(hp, 80) + 6.02) < 0.05, `HP order ${order}`);
    const lp = withEq([], {
      crossover: {
        highpass: { enabled: false, freq: 80, order: 4 },
        lowpass: { enabled: true, freq: 2000, order },
      },
    });
    assert.ok(Math.abs(magnitudeAt(lp, 2000) + 6.02) < 0.05, `LP order ${order}`);
  }
});

test('disabled bands do not change the response', () => {
  const s = withEq([band({ enabled: false, gain: 12 })]);
  const r = computeResponse(s);
  assert.ok(r.points.every(p => Math.abs(p.db) < 1e-9));
  assert.equal(r.peakDb, 0);
});

test('computeResponse returns 256 log-spaced points from 20 Hz to 20 kHz by default', () => {
  const r = computeResponse(defaultDspSettings());
  assert.equal(r.points.length, 256);
  assert.ok(Math.abs(r.points[0].f - 20) < 1e-9);
  assert.ok(Math.abs(r.points[255].f - 20000) < 1e-6);
  assert.ok(r.points[1].f / r.points[0].f > 1.02);
});

test('bands stack', () => {
  const s = withEq([band({ id: 'a', gain: 3 }), band({ id: 'b', gain: 3 })]);
  assert.ok(Math.abs(magnitudeAt(s, 1000) - 6) < 0.1);
});

test('auto preamp cancels the highest boost, rounded away from zero to 0.1 dB', () => {
  const s = withEq([band({ freq: 1000, gain: 5.04, q: 2 })]);
  assert.equal(autoPreampDb(s), -5.1);
});

test('auto preamp is 0 when nothing boosts', () => {
  assert.equal(autoPreampDb(withEq([band({ gain: -6 })])), 0);
  assert.equal(autoPreampDb(defaultDspSettings()), 0);
});

test('auto preamp catches a narrow peak between grid points', () => {
  const s = withEq([band({ freq: 1234, gain: 10, q: 20 })]);
  assert.equal(autoPreampDb(s), -10);
});

test('computeResponse reports peak and auto preamp', () => {
  const s = withEq([band({ gain: 4 })]);
  const r = computeResponse(s);
  assert.ok(Math.abs(r.peakDb - 4) < 0.01);
  assert.equal(r.autoPreampDb, -4);
});
