import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { FakeAlsa } from '../test-support/fakeAlsa';
import {
  buildToneSamples,
  canonicalOutputPath,
  cardNumberForId,
  cardNumberForPath,
  isValidOutputPath,
  listPhysicalOutputs,
  listSilentUsbAudio,
  parseLaunchState,
  portLabel,
  readLaunchState,
  TONE,
} from './snapclientOutputs';

const usb = (port: string) => `pci-0000:00:14.0-usb-0:${port}:1.0`;
const usbv2 = (port: string) => `pci-0000:00:14.0-usbv2-0:${port}:1.0`;
const APPLE = 'USB-C to 3.5mm Headphone Jack Adapter';

function wyse(): FakeAlsa {
  // Built-in jack (card 0, with HDMI PCMs) and two identical Apple DACs.
  return new FakeAlsa()
    .addCard({ number: 0, id: 'PCH', name: 'HDA Intel PCH', driver: 'HDA-Intel', playback: [{ device: 0, name: 'ALC236 Analog' }, { device: 3, name: 'HDMI 0' }], capture: [0] })
    .addCard({ number: 1, id: 'A', name: APPLE, playback: [{ device: 0, name: 'USB Audio' }] })
    .addCard({ number: 2, id: 'A_1', name: APPLE, playback: [{ device: 0, name: 'USB Audio' }] })
    .link('pci-0000:00:1f.3', 0)
    .link(usb('1.2'), 1)
    .link(usbv2('1.2'), 1)
    .link(usb('1.3'), 2)
    .link(usbv2('1.3'), 2);
}

test('listPhysicalOutputs() shows each port once, playback only, without HDMI', async () => {
  const alsa = wyse();
  try {
    const outputs = await listPhysicalOutputs(alsa.root);
    assert.deepEqual(
      outputs.map(o => [o.path, o.device, o.pcm]),
      [
        ['pci-0000:00:14.0-usb-0:1.2:1.0', 0, 'hw:1,0'],
        ['pci-0000:00:14.0-usb-0:1.3:1.0', 0, 'hw:2,0'],
        ['pci-0000:00:1f.3', 0, 'hw:0,0'],
      ],
    );
    const dac = outputs[0];
    assert.equal(dac.cardName, APPLE);
    assert.equal(dac.cardId, 'A');
    assert.equal(dac.deviceName, 'USB Audio');
    assert.equal(dac.port, 'USB 1.2');
    assert.equal(outputs[2].port, 'PCI 00:1f.3');
  } finally {
    alsa.cleanup();
  }
});

test('listPhysicalOutputs() keeps a usbv2-only port', async () => {
  const alsa = new FakeAlsa().addCard({ number: 5, id: 'A', name: APPLE, playback: [{ device: 0, name: 'USB Audio' }] }).link(usbv2('2.1'), 5);
  try {
    const outputs = await listPhysicalOutputs(alsa.root);
    assert.deepEqual(outputs.map(o => o.path), [usbv2('2.1')]);
  } finally {
    alsa.cleanup();
  }
});

test('listPhysicalOutputs() returns [] when /dev/snd/by-path is missing', async () => {
  const outputs = await listPhysicalOutputs(path.join(os.tmpdir(), 'does-not-exist-' + Date.now()));
  assert.deepEqual(outputs, []);
});

test('cardNumberForPath() follows the link and its twin', async () => {
  const alsa = new FakeAlsa().addCard({ number: 4, id: 'A', name: APPLE, playback: [{ device: 0, name: 'USB Audio' }] }).link(usbv2('1.4'), 4);
  try {
    assert.equal(await cardNumberForPath(usb('1.4'), alsa.root), 4);
    assert.equal(await cardNumberForPath(usb('9.9'), alsa.root), null);
  } finally {
    alsa.cleanup();
  }
});

test('cardNumberForId() maps an ALSA card ID to its current number', async () => {
  const alsa = wyse();
  try {
    assert.equal(await cardNumberForId('A_1', alsa.root), 2);
    assert.equal(await cardNumberForId('Nope', alsa.root), null);
  } finally {
    alsa.cleanup();
  }
});

test('isValidOutputPath() accepts by-path names and rejects traversal', () => {
  assert.equal(isValidOutputPath(usb('1.2')), true);
  assert.equal(isValidOutputPath('pci-0000:00:1f.3'), true);
  assert.equal(isValidOutputPath('platform-bcm2835_audio'), true);
  for (const bad of ['', '../controlC0', 'a/b', '.hidden', 'x..y', 'a b', 'a;b']) {
    assert.equal(isValidOutputPath(bad), false, bad);
  }
});

test('canonicalOutputPath() prefers the -usb- name', () => {
  assert.equal(canonicalOutputPath(usbv2('1.2')), usb('1.2'));
  assert.equal(canonicalOutputPath(usb('1.2')), usb('1.2'));
  assert.equal(canonicalOutputPath('pci-0000:00:1f.3'), 'pci-0000:00:1f.3');
});

test('portLabel() gives a short label', () => {
  assert.equal(portLabel(usb('1.2')), 'USB 1.2');
  assert.equal(portLabel(usbv2('1.4.3')), 'USB 1.4.3');
  assert.equal(portLabel('pci-0000:00:1f.3'), 'PCI 00:1f.3');
  assert.equal(portLabel('platform-bcm2835_audio'), 'platform-bcm2835_audio');
});

test('parseLaunchState() reads the launcher state file', () => {
  const s = parseLaunchState(`status=running\npath=${usb('1.2')}\ndev=0\npcm=hw:2,0\nat=2026-12-02T14:32:00Z\n`);
  assert.deepEqual(s, { status: 'running', path: usb('1.2'), port: 'USB 1.2', dev: 0, pcm: 'hw:2,0', at: '2026-12-02T14:32:00Z' });
  const missing = parseLaunchState(`status=missing\npath=${usb('1.3')}\ndev=0\npcm=\nat=2026-12-02T14:33:00Z\n`);
  assert.equal(missing?.status, 'missing');
  assert.equal(missing?.pcm, null);
  assert.equal(parseLaunchState('garbage'), null);
  assert.equal(parseLaunchState('status=weird\npath=x\n'), null);
});

test('readLaunchState() reads <dir>/<id>/state and returns null when absent', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'state-'));
  try {
    mkdirSync(path.join(dir, 'abc'));
    writeFileSync(path.join(dir, 'abc', 'state'), `status=lost\npath=${usb('1.2')}\ndev=0\npcm=hw:1,0\nat=2026-12-02T15:00:00Z\n`);
    assert.equal((await readLaunchState('abc', dir))?.status, 'lost');
    assert.equal(await readLaunchState('missing', dir), null);
    assert.equal(await readLaunchState('../abc', dir), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('buildToneSamples(): 1 s stereo S16LE, -24 dBFS peak, 700 Hz, faded ends', () => {
  const buf = buildToneSamples();
  const frames = TONE.sampleRate * TONE.seconds;
  assert.equal(buf.length, frames * TONE.channels * 2);

  const left: number[] = [];
  for (let i = 0; i < frames; i++) {
    const l = buf.readInt16LE(i * 4);
    const r = buf.readInt16LE(i * 4 + 2);
    assert.equal(l, r);
    left.push(l);
  }
  const peak = Math.max(...left.map(Math.abs));
  const expectedPeak = 32767 * 10 ** (-24 / 20);
  assert.ok(Math.abs(peak - expectedPeak) < 5, `peak ${peak}`);

  assert.equal(left[0], 0);
  assert.equal(left[frames - 1], 0);
  const fadeFrames = TONE.sampleRate * TONE.fadeSeconds;
  assert.ok(Math.max(...left.slice(0, fadeFrames / 4).map(Math.abs)) < expectedPeak / 2, 'fade in');

  let crossings = 0;
  for (let i = 1; i < frames; i++) if ((left[i - 1] < 0) !== (left[i] < 0)) crossings++;
  assert.ok(Math.abs(crossings - 2 * TONE.frequency) <= 4, `crossings ${crossings}`);
});

// /sys/bus/usb/devices as udev and snd-usb-audio leave it: one entry per
// device and one per interface (<dev>:<config>.<iface>).
function fakeUsb(devices: { name: string; vendor: string; product: string; label: string; ifaces: { cls: string; sound?: boolean }[] }[]): string {
  const root = mkdtempSync(path.join(os.tmpdir(), 'usb-'));
  const dir = path.join(root, 'sys/bus/usb/devices');
  mkdirSync(dir, { recursive: true });
  mkdirSync(path.join(dir, 'usb1'));
  writeFileSync(path.join(dir, 'usb1', 'idVendor'), '1d6b\n');
  for (const d of devices) {
    mkdirSync(path.join(dir, d.name));
    writeFileSync(path.join(dir, d.name, 'idVendor'), `${d.vendor}\n`);
    writeFileSync(path.join(dir, d.name, 'idProduct'), `${d.product}\n`);
    writeFileSync(path.join(dir, d.name, 'product'), `${d.label}\n`);
    d.ifaces.forEach((iface, i) => {
      const ifDir = path.join(dir, `${d.name}:1.${i}`);
      mkdirSync(ifDir);
      writeFileSync(path.join(ifDir, 'bInterfaceClass'), `${iface.cls}\n`);
      if (iface.sound) mkdirSync(path.join(ifDir, 'sound', 'card1'), { recursive: true });
    });
  }
  return root;
}

test('listSilentUsbAudio() flags an Apple adapter with nothing in its jack', async () => {
  const root = fakeUsb([
    { name: '1-1.2', vendor: '05ac', product: '110a', label: APPLE, ifaces: [{ cls: '03' }] },
    { name: '1-1.3', vendor: '05ac', product: '110a', label: APPLE, ifaces: [{ cls: '01', sound: true }, { cls: '01' }, { cls: '03' }] },
    { name: '1-1.4', vendor: '0bda', product: '5411', label: 'Hub', ifaces: [{ cls: '09' }] },
  ]);
  try {
    assert.deepEqual(await listSilentUsbAudio(root), [
      { port: 'USB 1.2', product: APPLE, reason: 'no-plug' },
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('listSilentUsbAudio() flags a USB audio device that no ALSA driver claimed', async () => {
  const root = fakeUsb([
    { name: '1-2', vendor: '05ac', product: '110a', label: APPLE, ifaces: [{ cls: '01' }, { cls: '01' }, { cls: '03' }] },
  ]);
  try {
    assert.deepEqual(await listSilentUsbAudio(root), [
      { port: 'USB 2', product: APPLE, reason: 'no-driver' },
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('listSilentUsbAudio() returns [] without /sys/bus/usb/devices', async () => {
  assert.deepEqual(await listSilentUsbAudio(path.join(os.tmpdir(), 'no-sys-' + Date.now())), []);
});
