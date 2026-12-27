import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  dspSettingsSchema,
  updateDspBodySchema,
  presetBodySchema,
  volumeBodySchema,
  dspActionParamsSchema,
  rewImportBodySchema,
} from './schema';
import { defaultDspSettings } from './defaults';

const band = { id: 'a', enabled: true, type: 'peaking', freq: 1000, gain: -3, q: 1 };

function withChange(mutate: (s: any) => void): any {
  const s: any = structuredClone(defaultDspSettings());
  mutate(s);
  return s;
}

test('default settings are valid', () => {
  assert.equal(dspSettingsSchema.safeParse(defaultDspSettings()).success, true);
});

test('phase alignment bands survive settings validation', () => {
  const allpass = { ...band, type: 'allpass', freq: 80, gain: 0 };
  assert.deepEqual(dspSettingsSchema.parse({ ...defaultDspSettings(), eq: [allpass] }).eq, [allpass]);
});

test('a full set of bands and crossovers is valid', () => {
  const s = withChange(x => {
    x.eq = Array.from({ length: 20 }, (_, i) => ({ ...band, id: String(i) }));
    x.crossover.highpass = { enabled: true, freq: 80, order: 8 };
    x.channels[0].delayMs = 500;
  });
  assert.equal(dspSettingsSchema.safeParse(s).success, true);
});

const invalid: [string, (s: any) => void][] = [
  ['21 bands', s => (s.eq = Array.from({ length: 21 }, (_, i) => ({ ...band, id: String(i) })))],
  ['band frequency at Nyquist', s => (s.eq = [{ ...band, freq: 24000 }])],
  ['band frequency below 10 Hz', s => (s.eq = [{ ...band, freq: 5 }])],
  ['gain above 24 dB', s => (s.eq = [{ ...band, gain: 25 }])],
  ['Q of 0', s => (s.eq = [{ ...band, q: 0 }])],
  ['unknown band type', s => (s.eq = [{ ...band, type: 'unsupported' }])],
  ['crossover order 3', s => (s.crossover.lowpass.order = 3)],
  ['crossover above Nyquist', s => ((s.samplerate = 44100), (s.crossover.lowpass.freq = 23000))],
  ['chunksize 4096', s => (s.chunksize = 4096)],
  ['samplerate 22050', s => (s.samplerate = 22050)],
  ['delay over 500 ms', s => (s.channels[1].delayMs = 501)],
  ['trim over +12 dB', s => (s.channels[0].trimDb = 13)],
  ['positive clip limit', s => (s.limiter.clipLimitDb = 1)],
  ['latency offset under -100', s => (s.latencyOffsetMs = -101)],
  ['three channels', s => s.channels.push({ trimDb: 0, delayMs: 0, invert: false, mute: false })],
  ['NaN preamp', s => (s.preampDb = Number.NaN)],
  ['unknown channel mode', s => (s.channelMode = 'surround')],
];

for (const [name, mutate] of invalid) {
  test(`rejects ${name}`, () => {
    assert.equal(dspSettingsSchema.safeParse(withChange(mutate)).success, false);
  });
}

test('update body needs enabled and settings', () => {
  assert.equal(updateDspBodySchema.safeParse({ enabled: true, settings: defaultDspSettings() }).success, true);
  assert.equal(updateDspBodySchema.safeParse({ settings: defaultDspSettings() }).success, false);
});

test('preset body drops hardware fields and needs a name', () => {
  const parsed = presetBodySchema.parse({ name: ' Living room ', settings: defaultDspSettings() });
  assert.equal(parsed.name, 'Living room');
  assert.equal('samplerate' in parsed.settings, false);
  assert.equal('chunksize' in parsed.settings, false);
  assert.equal('latencyOffsetMs' in parsed.settings, false);
  assert.equal(presetBodySchema.safeParse({ name: '  ', settings: defaultDspSettings() }).success, false);
});

test('volume is limited to -60..+12 dB', () => {
  assert.equal(volumeBodySchema.safeParse({ db: -60 }).success, true);
  assert.equal(volumeBodySchema.safeParse({ db: 12.5 }).success, false);
});

test('action params only allow start, stop and restart', () => {
  assert.equal(dspActionParamsSchema.safeParse({ id: 'x', action: 'restart' }).success, true);
  assert.equal(dspActionParamsSchema.safeParse({ id: 'x', action: 'volume' }).success, false);
});

test('REW import text is capped at 64 KiB', () => {
  assert.equal(rewImportBodySchema.safeParse({ text: 'x'.repeat(65 * 1024) }).success, false);
  assert.equal(rewImportBodySchema.safeParse({ text: 'Filter 1: ON PK Fc 100 Hz Gain -1 dB Q 1' }).success, true);
});
