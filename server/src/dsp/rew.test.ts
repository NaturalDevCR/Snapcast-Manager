import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseRewFilters } from './rew';

const strip = (bands: any[]) => bands.map(({ id: _id, ...rest }) => rest);

test('parses a REW filter settings export', () => {
  const text = [
    'Filter Settings file',
    '',
    'Room EQ V5.31',
    'Dated: 16-Dec-2026 10:00:00',
    '',
    'Notes:',
    '',
    'Equaliser: Generic',
    'Filter  1: ON  PK       Fc   63.0 Hz  Gain  -5.0 dB  Q  4.00',
    'Filter  2: ON  LSC      Fc   100 Hz   Gain   3.0 dB  Q  0.71',
    'Filter  3: ON  HS       Fc   8000 Hz  Gain  -2.0 dB',
    'Filter  4: OFF PK       Fc   250 Hz   Gain  -1.0 dB  Q  2.00',
    'Filter  5: ON  None',
  ].join('\r\n');
  const result = parseRewFilters(text);
  assert.deepEqual(strip(result.bands), [
    { enabled: true, type: 'peaking', freq: 63, gain: -5, q: 4 },
    { enabled: true, type: 'lowshelf', freq: 100, gain: 3, q: 0.71 },
    { enabled: true, type: 'highshelf', freq: 8000, gain: -2, q: 0.7071 },
    { enabled: false, type: 'peaking', freq: 250, gain: -1, q: 2 },
  ]);
  assert.deepEqual(result.warnings, []);
  assert.equal(result.preampDb, undefined);
  assert.equal(new Set(result.bands.map(b => b.id)).size, 4);
});

test('parses Equalizer APO lines with preamp, kHz, bandwidth and pass filters', () => {
  const text = [
    'Preamp: -6.5 dB',
    'Filter: ON PK Fc 1.5 kHz Gain 2 dB BW Oct 1',
    'Filter 2: ON LP Fc 18000 Hz',
    'Filter 3: ON HPQ Fc 30 Hz Q 0.5',
    'Filter 4: ON LPQ Fc 15000 Hz Q 1',
    'Filter 5: ON HP Fc 20 Hz',
    'Filter 6: ON NO Fc 60 Hz',
    'Filter 7: ON PEQ Fc 63,5 Hz Gain -3,5 dB Q 2',
  ].join('\n');
  const result = parseRewFilters(text);
  assert.equal(result.preampDb, -6.5);
  const bands = strip(result.bands);
  assert.equal(bands[0].type, 'peaking');
  assert.equal(bands[0].freq, 1500);
  assert.ok(Math.abs(bands[0].q - Math.SQRT2) < 1e-3, 'one octave is Q 1.414');
  assert.deepEqual(bands.slice(1), [
    { enabled: true, type: 'lowpass', freq: 18000, gain: 0, q: 0.7071 },
    { enabled: true, type: 'highpass', freq: 30, gain: 0, q: 0.5 },
    { enabled: true, type: 'lowpass', freq: 15000, gain: 0, q: 1 },
    { enabled: true, type: 'highpass', freq: 20, gain: 0, q: 0.7071 },
    { enabled: true, type: 'notch', freq: 60, gain: 0, q: 30 },
    { enabled: true, type: 'peaking', freq: 63.5, gain: -3.5, q: 2 },
  ]);
});

test('unknown filter types and broken lines become warnings', () => {
  const result = parseRewFilters(
    ['Filter 1: ON AP Fc 100 Hz Q 1', 'Filter 2: ON PK Gain -3 dB Q 1', 'random text', 'Filter 3: ON PK Fc 90 Hz Gain -3 dB Q 1'].join('\n'),
  );
  assert.equal(result.bands.length, 1);
  assert.equal(result.warnings.length, 2);
  assert.match(result.warnings[0], /Filter 1/);
  assert.match(result.warnings[1], /Filter 2/);
});

test('keeps at most 20 bands and warns about the rest', () => {
  const lines = Array.from({ length: 23 }, (_, i) => `Filter ${i + 1}: ON PK Fc ${100 + i} Hz Gain -1 dB Q 1`);
  const result = parseRewFilters(lines.join('\n'));
  assert.equal(result.bands.length, 20);
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0], /3/);
});

test('empty input gives no bands and no warnings', () => {
  assert.deepEqual(parseRewFilters(''), { bands: [], warnings: [] });
});
