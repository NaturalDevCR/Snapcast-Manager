import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCamillaConfig,
  serializeCamillaConfig,
  dspLatencyMs,
  loopbackCaptureDevice,
  loopbackPlaybackDevice,
  dspPort,
} from './config';
import { defaultDspSettings } from './defaults';
import type { DspSettings, EqBand } from '@shared/dsp';

const ctx = { subdevice: 3, playbackDevice: 'hw:CARD=DAC,DEV=0', title: 'Kitchen' };

function settings(extra: Partial<DspSettings> = {}): DspSettings {
  return { ...defaultDspSettings(), ...extra };
}

function band(partial: Partial<EqBand>): EqBand {
  return { id: 'x', enabled: true, type: 'peaking', freq: 1000, gain: -3, q: 1, ...partial };
}

test('loopback devices, port', () => {
  assert.equal(loopbackPlaybackDevice(3), 'hw:CARD=Loopback,DEV=1,SUBDEV=3');
  assert.equal(loopbackCaptureDevice(3), 'hw:CARD=Loopback,DEV=0,SUBDEV=3');
  assert.equal(dspPort(0), 18740);
  assert.equal(dspPort(7), 18747);
});

test('devices capture from the loopback substream and play to the card', () => {
  const cfg = buildCamillaConfig(settings({ samplerate: 44100, chunksize: 2048 }), ctx);
  assert.equal(cfg.title, 'Kitchen');
  assert.deepEqual(cfg.devices, {
    samplerate: 44100,
    chunksize: 2048,
    target_level: 2048,
    adjust_period: 10,
    enable_rate_adjust: true,
    capture: { type: 'Alsa', channels: 2, device: 'hw:CARD=Loopback,DEV=0,SUBDEV=3', format: 'S32_LE' },
    playback: { type: 'Alsa', channels: 2, device: 'hw:CARD=DAC,DEV=0' },
  });
});

test('an all-pass uses a phase-only biquad without a gain parameter', () => {
  const cfg = buildCamillaConfig(settings({ eq: [band({ type: 'allpass', freq: 80, q: 1.4 })] }), ctx);
  assert.deepEqual(cfg.filters!.eq_1, { type: 'Biquad', parameters: { type: 'Allpass', freq: 80, q: 1.4 } });
});

test('stereo with defaults: no mixer, only the limiter', () => {
  const cfg = buildCamillaConfig(settings(), ctx);
  assert.equal(cfg.mixers, undefined);
  assert.deepEqual(Object.keys(cfg.filters ?? {}), ['limiter']);
  assert.deepEqual(cfg.filters!.limiter, { type: 'Limiter', parameters: { clip_limit: -0.5, soft_clip: false } });
  assert.deepEqual(cfg.pipeline, [{ type: 'Filter', channels: [0, 1], names: ['limiter'] }]);
});

test('mono sums both inputs at -6.02 dB into both outputs', () => {
  const cfg = buildCamillaConfig(settings({ channelMode: 'mono' }), ctx);
  const mixer = cfg.mixers!.channel_mode;
  assert.deepEqual(mixer.channels, { in: 2, out: 2 });
  for (const dest of [0, 1]) {
    const m = mixer.mapping.find(x => x.dest === dest)!;
    assert.deepEqual(m.sources, [
      { channel: 0, gain: -6.02, inverted: false },
      { channel: 1, gain: -6.02, inverted: false },
    ]);
  }
  assert.deepEqual(cfg.pipeline[0], { type: 'Mixer', name: 'channel_mode' });
});

test('left, right and swap mappings', () => {
  const src = (mode: DspSettings['channelMode'], dest: number) =>
    buildCamillaConfig(settings({ channelMode: mode }), ctx).mixers!.channel_mode.mapping.find(x => x.dest === dest)!
      .sources.map(s => s.channel);
  assert.deepEqual([src('left', 0), src('left', 1)], [[0], [0]]);
  assert.deepEqual([src('right', 0), src('right', 1)], [[1], [1]]);
  assert.deepEqual([src('swap', 0), src('swap', 1)], [[1], [0]]);
});

test('auto preamp follows the EQ boost, manual preamp is used as given', () => {
  const auto = buildCamillaConfig(settings({ eq: [band({ gain: 4 })] }), ctx);
  assert.deepEqual(auto.filters!.preamp, { type: 'Gain', parameters: { gain: -4, inverted: false, scale: 'dB' } });
  const manual = buildCamillaConfig(settings({ preampMode: 'manual', preampDb: -2.5 }), ctx);
  assert.equal((manual.filters!.preamp.parameters as any).gain, -2.5);
  const none = buildCamillaConfig(settings({ eq: [band({ gain: -4 })] }), ctx);
  assert.equal(none.filters!.preamp, undefined);
});

test('EQ bands map to Biquad types and skip disabled bands', () => {
  const cfg = buildCamillaConfig(
    settings({
      eq: [
        band({ type: 'peaking', freq: 100, gain: -3, q: 2 }),
        band({ enabled: false }),
        band({ type: 'lowshelf', freq: 80, gain: -2, q: 0.7 }),
        band({ type: 'highshelf', freq: 8000, gain: -1, q: 0.7 }),
        band({ type: 'lowpass', freq: 18000, q: 0.707 }),
        band({ type: 'highpass', freq: 30, q: 0.707 }),
        band({ type: 'notch', freq: 60, q: 10 }),
      ],
    }),
    ctx,
  );
  const f = cfg.filters!;
  assert.deepEqual(f.eq_1, { type: 'Biquad', parameters: { type: 'Peaking', freq: 100, gain: -3, q: 2 } });
  assert.deepEqual(f.eq_2, { type: 'Biquad', parameters: { type: 'Lowshelf', freq: 80, gain: -2, q: 0.7 } });
  assert.deepEqual(f.eq_3, { type: 'Biquad', parameters: { type: 'Highshelf', freq: 8000, gain: -1, q: 0.7 } });
  assert.deepEqual(f.eq_4, { type: 'Biquad', parameters: { type: 'Lowpass', freq: 18000, q: 0.707 } });
  assert.deepEqual(f.eq_5, { type: 'Biquad', parameters: { type: 'Highpass', freq: 30, q: 0.707 } });
  assert.deepEqual(f.eq_6, { type: 'Biquad', parameters: { type: 'Notch', freq: 60, q: 10 } });
  assert.equal(f.eq_7, undefined);
});

test('crossover uses Linkwitz-Riley BiquadCombo filters', () => {
  const cfg = buildCamillaConfig(
    settings({
      crossover: {
        highpass: { enabled: true, freq: 80, order: 4 },
        lowpass: { enabled: true, freq: 2500, order: 8 },
      },
    }),
    ctx,
  );
  assert.deepEqual(cfg.filters!.crossover_hp, {
    type: 'BiquadCombo',
    parameters: { type: 'LinkwitzRileyHighpass', freq: 80, order: 4 },
  });
  assert.deepEqual(cfg.filters!.crossover_lp, {
    type: 'BiquadCombo',
    parameters: { type: 'LinkwitzRileyLowpass', freq: 2500, order: 8 },
  });
});

test('per-channel trim, polarity, mute and delay apply to their own channel only', () => {
  const cfg = buildCamillaConfig(
    settings({
      channels: [
        { trimDb: -1.5, delayMs: 2.5, invert: true, mute: false },
        { trimDb: 0, delayMs: 0, invert: false, mute: true },
      ],
    }),
    ctx,
  );
  assert.deepEqual(cfg.filters!.trim_l, {
    type: 'Gain',
    parameters: { gain: -1.5, inverted: true, mute: false, scale: 'dB' },
  });
  assert.deepEqual(cfg.filters!.trim_r, {
    type: 'Gain',
    parameters: { gain: 0, inverted: false, mute: true, scale: 'dB' },
  });
  assert.deepEqual(cfg.filters!.delay_l, { type: 'Delay', parameters: { delay: 2.5, unit: 'ms', subsample: false } });
  assert.equal(cfg.filters!.delay_r, undefined);
  assert.deepEqual(
    cfg.pipeline.filter(s => s.type === 'Filter' && s.channels.length === 1),
    [
      { type: 'Filter', channels: [0], names: ['trim_l', 'delay_l'] },
      { type: 'Filter', channels: [1], names: ['trim_r'] },
    ],
  );
});

test('pipeline order: mixer, preamp, EQ, crossover, per channel, limiter', () => {
  const cfg = buildCamillaConfig(
    settings({
      channelMode: 'mono',
      eq: [band({ gain: 2 })],
      crossover: { highpass: { enabled: true, freq: 80, order: 4 }, lowpass: { enabled: false, freq: 80, order: 4 } },
      channels: [
        { trimDb: -1, delayMs: 0, invert: false, mute: false },
        { trimDb: 0, delayMs: 0, invert: false, mute: false },
      ],
    }),
    ctx,
  );
  assert.deepEqual(cfg.pipeline, [
    { type: 'Mixer', name: 'channel_mode' },
    { type: 'Filter', channels: [0, 1], names: ['preamp', 'eq_1', 'crossover_hp'] },
    { type: 'Filter', channels: [0], names: ['trim_l'] },
    { type: 'Filter', channels: [0, 1], names: ['limiter'] },
  ]);
});

test('limiter off and nothing else: empty pipeline', () => {
  const cfg = buildCamillaConfig(settings({ limiter: { enabled: false, clipLimitDb: 0, softClip: true } }), ctx);
  assert.deepEqual(cfg.pipeline, []);
  assert.equal(cfg.filters, undefined);
});

test('serialize: comment header then parseable JSON', () => {
  const text = serializeCamillaConfig(buildCamillaConfig(settings(), ctx));
  const [first, ...rest] = text.split('\n');
  assert.match(first, /^# /);
  assert.equal(JSON.parse(rest.join('\n')).title, 'Kitchen');
  assert.ok(text.endsWith('\n'));
});

test('latency: one chunk plus the rate-adjust target, rounded up, plus the offset', () => {
  assert.equal(dspLatencyMs(settings({ samplerate: 48000, chunksize: 1024 })), 43);
  assert.equal(dspLatencyMs(settings({ samplerate: 48000, chunksize: 512, latencyOffsetMs: 10 })), 32);
  assert.equal(dspLatencyMs(settings({ samplerate: 96000, chunksize: 2048, latencyOffsetMs: -100 })), 0);
});
