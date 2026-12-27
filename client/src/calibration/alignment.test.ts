/// <reference types="node" />
import { describe, expect, it } from 'vitest';
import { align, phaseAt, type Output } from './alignment';
import { frequencies } from './response';
import { timedSpectrum, type TimedTake } from './timing';
import { defaultDspSettings } from '../../../server/src/dsp/defaults';
import {
  makeMarker,
  makeSweep,
  markerSpacing,
  sweepOffset,
} from '../../../server/src/calibration/sweep';

function outputs(): Output[] {
  const sub = defaultDspSettings();
  sub.crossover.lowpass = { enabled: true, freq: 100, order: 4 };
  return [
    { id: 'main', settings: defaultDspSettings(), sub: false },
    { id: 'sub', settings: sub, sub: true },
  ];
}
function synth(angle: (hz: number) => number, level = 0.75): TimedTake {
  const sub = frequencies.map((f) => ({
    re: level * Math.cos(angle(f)),
    im: level * Math.sin(angle(f)),
  }));
  const main = frequencies.map(() => ({ re: 1, im: 0 }));
  return { individual: { main, sub }, combined: sub.map(({ re, im }) => ({ re: re + 1, im })) };
}
const delay = (ms: number) => (hz: number) => (-2 * Math.PI * hz * ms) / 1000;

describe('Subwoofer alignment', () => {
  it('delays the early side and corrects polarity without negative hardware delays', () => {
    const late = align(outputs(), [synth((hz) => Math.PI + delay(1.5)(hz))]);
    expect(late.changes?.get('main')).toMatchObject({ delayMs: 1.5, flip: false });
    expect(late.changes?.get('sub')).toMatchObject({ delayMs: 0, flip: true });
    expect(late.phaseErrors?.get('sub')?.measured).toBeGreaterThan(120);
    expect(late.phaseErrors?.get('sub')?.predicted).toBe(0);
    const early = align(outputs(), [synth(delay(-3)), synth(delay(-3.2))]);
    expect(early.changes?.get('sub')).toMatchObject({ delayMs: 3.1, flip: false });
    expect(early.changes?.has('main')).toBe(false);
    expect(early.seatGains).toHaveLength(2);
    expect(early.seatGains?.every((db) => db > 0)).toBe(true);
  });

  it('uses an all-pass only when it improves on delay and inversion', () => {
    const trial = { delayMs: 0, flip: false, allpass: { freq: 85, q: 2 } };
    const observed = synth((hz) => -phaseAt(hz, 48000, trial));
    const result = align(outputs(), [observed]);
    expect(result.changes?.get('sub')?.allpass).toMatchObject(trial.allpass);
    // The flatter slope of a centred all-pass is closely approximated by a delay.
    trial.allpass.freq = 100;
    const simple = align(outputs(), [synth((hz) => -phaseAt(hz, 48000, trial))]);
    expect(simple.changes?.get('sub')?.delayMs).toBeGreaterThan(0);
    expect(simple.changes?.get('sub')?.allpass).toBeUndefined();
    expect(align(outputs(), [synth(delay(0))]).error).toBe('aligned');
  });

  it('refuses mismatched sweeps, weak overlap, out-of-range delays and missing crossover', () => {
    const outputsList = outputs();
    const wrong = synth(delay(2));
    wrong.combined = synth(delay(-1)).combined;
    expect(align(outputsList, [wrong]).error).toBe('inconsistent');
    expect(align(outputsList, [synth(delay(2), 0.01)]).error).toBe('noOverlap');
    outputsList[0]!.settings.channels[0].delayMs = 499;
    expect(align(outputsList, [synth(delay(2))]).error).toBe('delayLimit');
    outputsList[1]!.settings.crossover.lowpass.enabled = false;
    expect(align(outputsList, [synth(delay(-2))]).error).toBe('needCross');
    expect(align(outputsList, [synth(delay(-2))], 90).changes?.get('sub')?.delayMs).toBe(2);
  });

  it('aligns multiple subs against the coherent sum of main zones', () => {
    const list = outputs();
    list.push({ ...list[0]!, id: 'rear' }, { ...list[1]!, id: 'sub2' });
    const take = synth(delay(-2));
    take.individual.rear = take.individual.main!;
    take.individual.sub2 = synth(delay(3)).individual.sub!;
    take.combined = take.combined.map(({ re, im }, i) => ({
      re: re + 1 + take.individual.sub2![i]!.re,
      im: im + take.individual.sub2![i]!.im,
    }));
    const result = align(list, [take]);
    expect(result.changes?.get('main')?.delayMs).toBe(3);
    expect(result.changes?.get('rear')?.delayMs).toBe(3);
    expect(result.changes?.get('sub')?.delayMs).toBe(5);
    expect(result.changes?.has('sub2')).toBe(false);
  });

  it('blocks a polarity change that would cancel the sum at another seat', () => {
    const inverted = synth(() => Math.PI);
    expect(align(outputs(), [inverted, inverted, synth(delay(0))]).error).toBe('seatConflict');
  });
});

function decode(buf: Buffer) {
  return Float32Array.from({ length: buf.length / 2 }, (_, i) => buf.readInt16LE(i * 2) / 32768);
}
it('recovers relative phase with independent capture starts and sample clock drift', () => {
  const marker = decode(makeMarker()),
    sweep = decode(makeSweep());
  const spectrum = (start: number, kind: string, drift: number) => {
    const x = new Float32Array(start + markerSpacing + 20000);
    function play(source: Float32Array, offset: number, gain: number) {
      for (let i = 0; i < source.length; i++) {
        const position = start + (offset + i) * drift;
        const j = Math.floor(position),
          mix = position - j;
        x[j] = x[j]! + source[i]! * gain * (1 - mix);
        x[j + 1] = x[j + 1]! + source[i]! * gain * mix;
      }
    }
    play(marker, 0, 1);
    if (kind !== 'sub') play(sweep, sweepOffset, 1);
    if (kind !== 'main') play(sweep, sweepOffset + 72, -0.8);
    play(marker, markerSpacing, 1);
    return timedSpectrum(x, sweep, marker, sweepOffset, markerSpacing);
  };
  const combined = spectrum(71034, 'both', 1.0001);
  const main = spectrum(81239, 'main', 0.99995);
  const sub = spectrum(90132, 'sub', 1);
  const result = align(outputs(), [{ combined, individual: { main, sub } }]);
  expect(result.changes?.get('sub')?.flip).toBe(true);
  expect(result.changes?.get('main')?.delayMs).toBeCloseTo(1.5, 1);
  expect(() => spectrum(71034, 'main', 1.001)).toThrow('badTiming');
  expect(() =>
    timedSpectrum(new Float32Array(800000), sweep, marker, sweepOffset, markerSpacing),
  ).toThrow('badTiming');
});
