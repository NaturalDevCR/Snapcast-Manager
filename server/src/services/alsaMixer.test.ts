// eslint-disable-next-line @typescript-eslint/ban-ts-comment -- same ts-node parameter-type bug as snapclientInstances.test.ts
// @ts-nocheck
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as execModule from '../platform/exec';
import { AlsaMixerService, MixerError, parseScontents } from './alsaMixer';

function stubModuleFn(mod: any, key: string, impl: (...args: any[]) => any): () => void {
  const original = mod[key];
  mod[key] = impl;
  return () => {
    mod[key] = original;
  };
}

// `amixer -D hw:CARD=PCH scontents` on an HDA Intel card with a Realtek
// codec, trimmed to the shapes the parser must handle.
const HDA = `Simple mixer control 'Master',0
  Capabilities: pvolume pvolume-joined pswitch pswitch-joined
  Playback channels: Mono
  Limits: Playback 0 - 87
  Mono: Playback 0 [0%] [-65.25dB] [off]
Simple mixer control 'Headphone',0
  Capabilities: pvolume pswitch
  Playback channels: Front Left - Front Right
  Limits: Playback 0 - 87
  Mono:
  Front Left: Playback 87 [100%] [0.00dB] [on]
  Front Right: Playback 60 [69%] [-20.25dB] [off]
Simple mixer control 'PCM',0
  Capabilities: pvolume
  Playback channels: Front Left - Front Right
  Limits: Playback 0 - 255
  Mono:
  Front Left: Playback 255 [100%]
  Front Right: Playback 255 [100%]
Simple mixer control 'IEC958',0
  Capabilities: pswitch pswitch-joined
  Playback channels: Mono
  Mono: Playback [on]
Simple mixer control 'IEC958',1
  Capabilities: pswitch pswitch-joined
  Playback channels: Mono
  Mono: Playback [off]
Simple mixer control 'Line',0
  Capabilities: pvolume pswitch cswitch cswitch-joined
  Playback channels: Front Left - Front Right
  Capture channels: Mono
  Limits: Playback 0 - 31
  Mono: Capture [off]
  Front Left: Playback 20 [65%] [-4.50dB] [on]
  Front Right: Playback 20 [65%] [-4.50dB] [on]
Simple mixer control 'Capture',0
  Capabilities: cvolume cswitch
  Capture channels: Front Left - Front Right
  Limits: Capture 0 - 63
  Front Left: Capture 39 [62%] [12.00dB] [on]
  Front Right: Capture 39 [62%] [12.00dB] [on]
Simple mixer control 'Auto-Mute Mode',0
  Capabilities: enum
  Items: 'Disabled' 'Speaker Only' 'Line Out+Speaker'
  Item0: 'Speaker Only'
Simple mixer control 'Input Source',0
  Capabilities: cenum
  Items: 'Mic' 'Line'
  Item0: 'Mic'
`;

// Apple USB-C to 3.5 mm adapter.
const APPLE = `Simple mixer control 'Headset',0
  Capabilities: pvolume pswitch pswitch-joined
  Playback channels: Front Left - Front Right
  Limits: Playback 0 - 120
  Mono:
  Front Left: Playback 103 [86%] [-17.00dB] [on]
  Front Right: Playback 103 [86%] [-17.00dB] [on]
`;

test('parseScontents() reads volume, switch and enum controls and drops capture-only ones', () => {
  const controls = parseScontents(HDA);
  assert.deepEqual(controls.map(c => `${c.name},${c.index}`), [
    'Master,0', 'Headphone,0', 'PCM,0', 'IEC958,0', 'IEC958,1', 'Line,0', 'Auto-Mute Mode,0',
  ]);
});

test('parseScontents() reads a joined mono control', () => {
  const master = parseScontents(HDA)[0]!;
  assert.deepEqual(master, {
    name: 'Master',
    index: 0,
    volume: { min: 0, max: 87, channels: [{ name: 'Mono', value: 0, percent: 0, db: -65.25 }] },
    switch: { channels: [{ name: 'Mono', on: false }] },
    enumeration: null,
  });
});

test('parseScontents() keeps each stereo channel, skipping the empty Mono line', () => {
  const hp = parseScontents(HDA)[1]!;
  assert.deepEqual(hp.volume!.channels, [
    { name: 'Front Left', value: 87, percent: 100, db: 0 },
    { name: 'Front Right', value: 60, percent: 69, db: -20.25 },
  ]);
  assert.deepEqual(hp.switch!.channels, [
    { name: 'Front Left', on: true },
    { name: 'Front Right', on: false },
  ]);
});

test('parseScontents() handles volumes without dB and switch-only controls', () => {
  const [, , pcm, iec0, iec1] = parseScontents(HDA);
  assert.equal(pcm!.volume!.channels[0]!.db, null);
  assert.equal(pcm!.switch, null);
  assert.equal(iec0!.volume, null);
  assert.deepEqual(iec0!.switch, { channels: [{ name: 'Mono', on: true }] });
  assert.equal(iec1!.index, 1);
  assert.equal(iec1!.switch!.channels[0]!.on, false);
});

test('parseScontents() keeps only the playback part of a mixed control', () => {
  const line = parseScontents(HDA)[5]!;
  assert.equal(line.volume!.channels.length, 2);
  assert.deepEqual(line.switch!.channels.map(c => c.name), ['Front Left', 'Front Right']);
});

test('parseScontents() reads an enum and its current item', () => {
  const auto = parseScontents(HDA)[6]!;
  assert.deepEqual(auto.enumeration, { items: ['Disabled', 'Speaker Only', 'Line Out+Speaker'], current: 'Speaker Only' });
  assert.equal(auto.volume, null);
  assert.equal(auto.switch, null);
});

test('parseScontents() reads the Apple adapter', () => {
  const [headset] = parseScontents(APPLE);
  assert.equal(headset!.name, 'Headset');
  assert.equal(headset!.volume!.max, 120);
  assert.equal(headset!.volume!.channels[1]!.percent, 86);
});

// ---- service ----

type Call = { bin: string; args: string[] };

function service(calls: Call[], scontents = HDA, cards = ' 0 [PCH            ]: HDA-Intel - HDA Intel PCH\n') {
  const restore = stubModuleFn(execModule, 'run', async (bin: string, args: string[]) => {
    calls.push({ bin, args });
    if (bin === 'amixer' && args.includes('scontents')) return { stdout: scontents, stderr: '' };
    return { stdout: '', stderr: '' };
  });
  const svc = new AlsaMixerService({ readCards: async () => cards, store: async () => {} });
  return { svc, restore };
}

const sets = (calls: Call[]) => calls.filter(c => c.args.includes('sset')).map(c => c.args);

test('setControl(): percent applies to every channel, unmute is not implied', async () => {
  const calls: Call[] = [];
  const { svc, restore } = service(calls);
  try {
    await svc.setControl('PCH', { name: 'Headphone', index: 0, percent: 80 });
    assert.deepEqual(sets(calls), [['-D', 'hw:CARD=PCH', '-q', 'sset', 'Headphone,0', 'playback', '80%']]);
  } finally {
    restore();
  }
});

test('setControl(): percents set one value per channel', async () => {
  const calls: Call[] = [];
  const { svc, restore } = service(calls);
  try {
    await svc.setControl('PCH', { name: 'Headphone', index: 0, percents: [80, 40] });
    assert.deepEqual(sets(calls), [['-D', 'hw:CARD=PCH', '-q', 'sset', 'Headphone,0', 'playback', '80%,40%']]);
  } finally {
    restore();
  }
});

test('setControl(): on/off and enum items', async () => {
  const calls: Call[] = [];
  const { svc, restore } = service(calls);
  try {
    await svc.setControl('PCH', { name: 'Master', index: 0, on: true });
    await svc.setControl('PCH', { name: 'IEC958', index: 1, on: false });
    await svc.setControl('PCH', { name: 'Auto-Mute Mode', index: 0, item: 'Disabled' });
    assert.deepEqual(sets(calls), [
      ['-D', 'hw:CARD=PCH', '-q', 'sset', 'Master,0', 'playback', 'unmute'],
      ['-D', 'hw:CARD=PCH', '-q', 'sset', 'IEC958,1', 'playback', 'mute'],
      ['-D', 'hw:CARD=PCH', '-q', 'sset', 'Auto-Mute Mode,0', 'Disabled'],
    ]);
  } finally {
    restore();
  }
});

test('setControl() returns the control re-read after the write', async () => {
  const calls: Call[] = [];
  const { svc, restore } = service(calls);
  try {
    const control = await svc.setControl('PCH', { name: 'Master', index: 0, percent: 50 });
    assert.equal(control.name, 'Master');
    assert.equal(calls.filter(c => c.args.includes('scontents')).length, 2);
  } finally {
    restore();
  }
});

test('setControl() rejects what the card does not offer', async () => {
  const calls: Call[] = [];
  const { svc, restore } = service(calls);
  try {
    const bad: [string, any, RegExp, number][] = [
      ['NOPE', { name: 'Master', index: 0, percent: 1 }, /not found/, 404],
      ['bad id!', { name: 'Master', index: 0, percent: 1 }, /Invalid card/, 400],
      ['PCH', { name: 'Missing', index: 0, percent: 1 }, /not found/, 404],
      ['PCH', { name: 'IEC958', index: 0, percent: 50 }, /no volume/, 400],
      ['PCH', { name: 'PCM', index: 0, on: true }, /no switch/, 400],
      ['PCH', { name: 'Master', index: 0, item: 'x' }, /no options/, 400],
      ['PCH', { name: 'Auto-Mute Mode', index: 0, item: 'Bogus' }, /not an option/, 400],
      ['PCH', { name: 'Headphone', index: 0, percents: [1] }, /2 channels/, 400],
      ['PCH', { name: 'Master', index: 0, percent: 101 }, /0 to 100/, 400],
      ['PCH', { name: 'Capture', index: 0, percent: 10 }, /not found/, 404],
    ];
    for (const [card, change, message, status] of bad) {
      await assert.rejects(svc.setControl(card, change), (err: unknown) => {
        assert.ok(err instanceof MixerError, `expected MixerError for ${JSON.stringify(change)}`);
        assert.match(err.message, message);
        assert.equal(err.status, status);
        return true;
      });
    }
    assert.deepEqual(sets(calls), []);
  } finally {
    restore();
  }
});

test('the mixer state is stored once, after the last of several writes', async () => {
  const restore = stubModuleFn(execModule, 'run', async (_bin: string, args: string[]) =>
    args.includes('scontents') ? { stdout: HDA, stderr: '' } : { stdout: '', stderr: '' });
  let stores = 0;
  const svc = new AlsaMixerService({
    readCards: async () => ' 0 [PCH            ]: HDA-Intel - HDA Intel PCH\n',
    store: async () => { stores++; },
    storeDelayMs: 20,
  });
  try {
    await svc.setControl('PCH', { name: 'Master', index: 0, percent: 10 });
    await svc.setControl('PCH', { name: 'Master', index: 0, percent: 20 });
    await svc.setControl('PCH', { name: 'Master', index: 0, percent: 30 });
    assert.equal(stores, 0, 'not stored while changes keep coming');
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(stores, 1);
  } finally {
    restore();
  }
});

test('listCards() reads /proc/asound/cards and adds the by-path port', async () => {
  const svc = new AlsaMixerService({
    readCards: async () =>
      ' 0 [PCH            ]: HDA-Intel - HDA Intel PCH\n                      HDA Intel PCH at 0xa1210000 irq 133\n' +
      ' 1 [A              ]: USB-Audio - USB-C to 3.5mm Headphone Jack Adapter\n                      Apple, Inc. ...\n',
    portForCard: async (n: number) => (n === 1 ? 'USB 1.2' : 'PCI 00:0e.0'),
  });
  assert.deepEqual(await svc.listCards(), [
    { number: 0, id: 'PCH', name: 'HDA Intel PCH', port: 'PCI 00:0e.0' },
    { number: 1, id: 'A', name: 'USB-C to 3.5mm Headphone Jack Adapter', port: 'USB 1.2' },
  ]);
});
