import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeAlsa } from '../test-support/fakeAlsa';
import {
  diagnoseZones,
  parsePcmStatus,
  parseHwParams,
  instanceIdFromCgroup,
  type ZoneInput,
} from './snapclientDiagnostics';

const APPLE = 'USB-C to 3.5mm Headphone Jack Adapter';
const PORT_A = 'pci-0000:00:14.0-usb-0:1.2:1.0';
const PORT_B = 'pci-0000:00:14.0-usb-0:1.3:1.0';
const unit = (id: string) => `snapclient-manager-${id}.service`;

function twoDacs(): FakeAlsa {
  return new FakeAlsa()
    .addCard({ number: 1, id: 'A', name: APPLE, playback: [{ device: 0, name: 'USB Audio' }] })
    .addCard({ number: 2, id: 'A_1', name: APPLE, playback: [{ device: 0, name: 'USB Audio' }] })
    .link(PORT_A, 1)
    .link(PORT_B, 2);
}

function zone(over: Partial<ZoneInput> = {}): ZoneInput {
  return {
    id: 'z1', name: 'Spa', host: '127.0.0.1', port: 1704, soundcard: 'hw:1,0', hostId: null, instanceNum: 1,
    outputPath: PORT_A, outputDev: 0, status: 'active', ...over,
  };
}

test('parsePcmStatus(): closed, open with owner, open without owner', () => {
  assert.deepEqual(parsePcmStatus('closed\n'), { open: false, ownerPid: null });
  assert.deepEqual(parsePcmStatus('state: RUNNING\nowner_pid   : 4321\ntrigger_time: 1.0\n'), { open: true, ownerPid: 4321 });
  assert.deepEqual(parsePcmStatus('state: PREPARED\n'), { open: true, ownerPid: null });
});

test('parseHwParams(): closed and open', () => {
  assert.equal(parseHwParams('closed\n'), null);
  assert.deepEqual(
    parseHwParams('access: RW_INTERLEAVED\nformat: S24_3LE\nsubformat: STD\nchannels: 2\nrate: 44100 (44100/1)\n'),
    { format: 'S24_3LE', rate: 44100, channels: 2 },
  );
});

test('instanceIdFromCgroup(): v2, v1 and foreign cgroups', () => {
  assert.equal(instanceIdFromCgroup('0::/system.slice/snapclient-manager-3f2a-b1.service\n'), '3f2a-b1');
  assert.equal(instanceIdFromCgroup('12:pids:/x\n1:name=systemd:/system.slice/snapclient-manager-inst-1700000000000.service\n'), 'inst-1700000000000');
  assert.equal(instanceIdFromCgroup('0::/system.slice/pipewire.service\n'), null);
});

test('with DSP on, CamillaDSP holding the card counts as the zone playing', async () => {
  const alsa = twoDacs().addProcess(501, 'camilladsp', unit('z1-dsp')).setPcmOpen(1, 0, 501);
  try {
    const [d] = await diagnoseZones([zone()], alsa.root);
    assert.equal(d.state, 'playing');
    assert.equal(d.holder!.instanceName, 'Spa');
    assert.deepEqual(d.warnings, []);
  } finally {
    alsa.cleanup();
  }
});

test('playing: own snapclient holds the PCM; format and rate shown', async () => {
  const alsa = twoDacs().addProcess(500, 'snapclient', unit('z1')).setPcmOpen(1, 0, 500);
  try {
    const [d] = await diagnoseZones([zone()], alsa.root);
    assert.equal(d.state, 'playing');
    assert.equal(d.pcm, 'hw:1,0');
    assert.equal(d.savedOutput, PORT_A);
    assert.equal(d.outputPort, 'USB 1.2');
    assert.equal(d.snapclientPid, 500);
    assert.deepEqual(d.holder, { pid: 500, process: 'snapclient', instanceId: 'z1', instanceName: 'Spa' });
    assert.deepEqual(d.stream, { format: 'S16_LE', rate: 48000, channels: 2 });
    assert.deepEqual(d.warnings, []);
  } finally {
    alsa.cleanup();
  }
});

test('idle: snapclient running and PCM free is not an error', async () => {
  const alsa = twoDacs().addProcess(500, 'snapclient', unit('z1'));
  try {
    const [d] = await diagnoseZones([zone()], alsa.root);
    assert.equal(d.state, 'idle');
    assert.equal(d.snapclientPid, 500);
    assert.equal(d.holder, null);
    assert.equal(d.stream, null);
    assert.deepEqual(d.warnings, []);
  } finally {
    alsa.cleanup();
  }
});

test('stopped and missing', async () => {
  const alsa = twoDacs();
  try {
    const [stopped, missing] = await diagnoseZones(
      [zone({ status: 'inactive' }), zone({ id: 'z2', name: 'Patio', outputPath: 'pci-0000:00:14.0-usb-0:9.9:1.0' })],
      alsa.root,
    );
    assert.equal(stopped.state, 'stopped');
    assert.equal(stopped.snapclientPid, null);
    assert.equal(missing.state, 'missing');
    assert.equal(missing.pcm, null);
  } finally {
    alsa.cleanup();
  }
});

test('follows the port when the card number changes', async () => {
  const alsa = twoDacs().link(PORT_A, 2);
  try {
    const [d] = await diagnoseZones([zone()], alsa.root);
    assert.equal(d.pcm, 'hw:2,0');
  } finally {
    alsa.cleanup();
  }
});

test('foreign process holding the PCM is flagged', async () => {
  const alsa = twoDacs().addProcess(500, 'snapclient', unit('z1')).addProcess(700, 'pipewire').setPcmOpen(1, 0, 700);
  try {
    const [d] = await diagnoseZones([zone()], alsa.root);
    assert.equal(d.state, 'idle');
    assert.deepEqual(d.holder, { pid: 700, process: 'pipewire', instanceId: null, instanceName: null });
    assert.deepEqual(d.warnings, [{ kind: 'foreign-holder', pid: 700, process: 'pipewire', instanceName: null }]);
  } finally {
    alsa.cleanup();
  }
});

test('two zones on the same PCM: shared-pcm on both, foreign-holder on the one not playing', async () => {
  const alsa = twoDacs()
    .addProcess(500, 'snapclient', unit('z1'))
    .addProcess(600, 'snapclient', unit('z2'))
    .setPcmOpen(1, 0, 600);
  try {
    const [spa, cocina] = await diagnoseZones(
      [zone(), zone({ id: 'z2', name: 'Cocina', outputPath: null, outputDev: null, soundcard: 'hw:CARD=A,DEV=0' })],
      alsa.root,
    );
    assert.equal(cocina.pcm, 'hw:1,0');
    assert.equal(cocina.state, 'playing');
    assert.deepEqual(cocina.warnings, [{ kind: 'shared-pcm', pcm: 'hw:1,0', others: [{ id: 'z1', name: 'Spa' }] }]);
    assert.equal(spa.state, 'idle');
    assert.deepEqual(spa.warnings, [
      { kind: 'shared-pcm', pcm: 'hw:1,0', others: [{ id: 'z2', name: 'Cocina' }] },
      { kind: 'foreign-holder', pid: 600, process: 'snapclient', instanceName: 'Cocina' },
    ]);
  } finally {
    alsa.cleanup();
  }
});

test('same host ID + instance on the same server is flagged; another server is not', async () => {
  const alsa = twoDacs();
  try {
    const [a, b, c] = await diagnoseZones(
      [
        zone({ hostId: 'wyse' }),
        zone({ id: 'z2', name: 'Cocina', hostId: 'wyse', outputPath: PORT_B }),
        zone({ id: 'z3', name: 'Bar', hostId: 'wyse', port: 1804, outputPath: null, outputDev: null, soundcard: 'default' }),
      ],
      alsa.root,
    );
    assert.deepEqual(a.warnings, [
      { kind: 'duplicate-client', hostId: 'wyse', instanceNum: 1, server: '127.0.0.1:1704', others: [{ id: 'z2', name: 'Cocina' }] },
    ]);
    assert.equal(b.warnings.length, 1);
    assert.deepEqual(c.warnings, []);
    assert.equal(c.state, 'unverifiable');
    assert.equal(c.pcm, null);
    assert.equal(c.savedOutput, 'default');
  } finally {
    alsa.cleanup();
  }
});
