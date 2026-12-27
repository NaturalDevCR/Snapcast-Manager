// eslint-disable-next-line @typescript-eslint/ban-ts-comment -- see snapclientInstances.test.ts's header
// @ts-nocheck
//
// Same isolation and stubbing pattern as snapclientInstances.test.ts.

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'path';
import * as os from 'os';

const tmpDbPath = path.join(os.tmpdir(), `dsp-test-${process.pid}-${Date.now()}.db`);
process.env.DB_PATH = tmpDbPath;
process.env.NODE_ENV = 'test';

import { dspService, buildDspServiceContent, dspUnitName } from './dsp';
import { snapclientInstanceService } from './snapclientInstances';
import { camillaDspService } from './camilladsp';
import * as execModule from '../platform/exec';
import * as systemdModule from '../platform/systemd';
import * as filesModule from '../platform/files';
import * as wsModule from '../dsp/wsClient';
import { defaultDspSettings } from '../dsp/defaults';
import db from '../database';

function stub(mod: any, key: string, impl: any): () => void {
  const original = mod[key];
  mod[key] = impl;
  return () => {
    mod[key] = original;
  };
}

type Call = { kind: string; args: any[] };

let calls: Call[];
let files: Record<string, string>;
let wsCommands: any[];
let wsFails: boolean;
let checkResult: any;
let installed: boolean;
let loopback: boolean;
let restores: (() => void)[];

beforeEach(() => {
  calls = [];
  files = {};
  wsCommands = [];
  wsFails = false;
  checkResult = { ok: true };
  installed = true;
  loopback = true;
  restores = [
    stub(execModule, 'needsSudo', () => true),
    stub(execModule, 'run', async (bin: string, args: string[]) => {
      calls.push({ kind: 'run', args: [bin, ...args] });
      if (bin === 'sudo' && args[0] === 'rm') for (const f of args.slice(2)) delete files[f];
      return { stdout: '', stderr: '' };
    }),
    stub(systemdModule, 'control', async (unit: string, action: string) => {
      calls.push({ kind: 'control', args: [unit, action] });
    }),
    stub(systemdModule, 'daemonReload', async () => {
      calls.push({ kind: 'daemonReload', args: [] });
    }),
    stub(systemdModule, 'activeState', async () => 'active'),
    stub(systemdModule, 'logs', async (unit: string) => `logs of ${unit}`),
    stub(filesModule, 'installPrivilegedFile', async (dest: string, content: string) => {
      files[dest] = content;
      calls.push({ kind: 'write', args: [dest] });
    }),
    stub(filesModule, 'readTextFile', async (file: string) => {
      if (!(file in files)) throw new Error('ENOENT');
      return files[file];
    }),
    stub(camillaDspService, 'isInstalled', async () => installed),
    stub(camillaDspService, 'isLoopbackLoaded', async () => loopback),
    stub(camillaDspService, 'checkConfig', async () => checkResult),
    stub(wsModule, 'sendCommand', async (port: number, command: any) => {
      wsCommands.push({ port, command });
      if (wsFails) throw new wsModule.CamillaUnavailableError('down');
      return undefined;
    }),
    stub(wsModule, 'readLiveState', async (port: number) => ({ running: true, state: 'Running', port })),
  ];
});

afterEach(() => {
  restores.forEach(r => r());
  db.prepare('DELETE FROM dsp_settings').run();
  db.prepare('DELETE FROM dsp_presets').run();
});

let counter = 0;
async function newInstance(soundcard = 'hw:CARD=DAC,DEV=0') {
  counter++;
  const inst = await snapclientInstanceService.createInstance({
    name: `Zone ${counter}`,
    host: '127.0.0.1',
    port: 1704,
    soundcard,
  });
  calls.length = 0;
  return inst;
}

const settings = (extra = {}) => ({ ...defaultDspSettings(), ...extra });
const envOf = (id: string) => files[`/etc/snapclient-manager/${id}.env`];
const controls = () => calls.filter(c => c.kind === 'control').map(c => c.args.join(' '));

test('unknown id: get/update/control/live/logs return null or false without touching the system', async () => {
  assert.equal(await dspService.get('nope'), null);
  assert.equal(await dspService.update('nope', { enabled: true, settings: settings() }), null);
  assert.equal(await dspService.control('nope', 'restart'), false);
  assert.equal(await dspService.getLive('nope'), null);
  assert.equal(await dspService.getLogs('nope'), null);
  assert.equal(await dspService.setVolume('nope', -10), false);
  assert.deepEqual(calls, []);
});

test('get on a zone that never used DSP returns defaults, disabled', async () => {
  const inst = await newInstance();
  const view = await dspService.get(inst.id);
  assert.equal(view.enabled, false);
  assert.equal(view.subdevice, null);
  assert.equal(view.port, null);
  assert.equal(view.unitStatus, 'inactive');
  assert.equal(view.latencyMs, 43);
  assert.deepEqual(view.settings, defaultDspSettings());
});

test('enabling writes config and unit, starts the DSP, then reroutes the snapclient', async () => {
  const inst = await newInstance();
  const view = await dspService.update(inst.id, { enabled: true, settings: settings({ channelMode: 'mono' }) });
  assert.equal(view.enabled, true);
  assert.equal(view.subdevice, 0);
  assert.equal(view.port, 18740);

  const config = JSON.parse(files[`/etc/snapclient-manager/dsp/${inst.id}.yml`].split('\n').slice(1).join('\n'));
  assert.equal(config.devices.capture.device, 'hw:CARD=Loopback,DEV=0,SUBDEV=0');
  assert.equal(config.devices.playback.device, 'hw:CARD=DAC,DEV=0');
  assert.ok(config.mixers.channel_mode);

  const unit = files[`/etc/systemd/system/${dspUnitName(inst.id)}`];
  assert.match(unit, /^User=snapaudio$/m);
  assert.match(unit, /-p 18740 -a 127\.0\.0\.1 /);

  assert.match(envOf(inst.id), /-s hw:CARD=Loopback,DEV=1,SUBDEV=0 .*--sampleformat 48000:32:\* --latency 43"/);
  assert.deepEqual(controls(), [
    `${dspUnitName(inst.id)} enable`,
    `${dspUnitName(inst.id)} start`,
    `snapclient-manager-${inst.id}.service restart`,
  ]);
});

test('when the DSP unit fails to start, the zone stays off and plays straight to the card', async () => {
  const inst = await newInstance();
  const restore = stub(systemdModule, 'control', async (unit: string, action: string) => {
    calls.push({ kind: 'control', args: [unit, action] });
    if (action === 'start') throw new Error('Job failed');
  });
  try {
    await assert.rejects(
      dspService.update(inst.id, { enabled: true, settings: settings({ channelMode: 'left' }) }),
      /Job failed/,
    );
  } finally {
    restore();
  }
  const view = await dspService.get(inst.id);
  assert.equal(view.enabled, false);
  assert.equal(view.settings.channelMode, 'left');
  assert.equal(files[`/etc/snapclient-manager/dsp/${inst.id}.yml`], undefined);
  assert.equal(files[`/etc/systemd/system/${dspUnitName(inst.id)}`], undefined);
  assert.doesNotMatch(envOf(inst.id) ?? '', /Loopback/);
  assert.ok(!controls().includes(`snapclient-manager-${inst.id}.service restart`));
});

test('each enabled zone gets the lowest free substream, and the 9th is refused', async () => {
  const ids = [];
  for (let i = 0; i < 8; i++) {
    const inst = await newInstance();
    ids.push(inst.id);
    assert.equal((await dspService.update(inst.id, { enabled: true, settings: settings() })).subdevice, i);
  }
  const ninth = await newInstance();
  await assert.rejects(dspService.update(ninth.id, { enabled: true, settings: settings() }), /8 zones/);

  await dspService.update(ids[3], { enabled: false, settings: settings() });
  assert.equal((await dspService.update(ninth.id, { enabled: true, settings: settings() })).subdevice, 3);
});

test('enabling is refused without CamillaDSP or the loopback, and when the config is rejected', async () => {
  const inst = await newInstance();
  installed = false;
  await assert.rejects(dspService.update(inst.id, { enabled: true, settings: settings() }), /Install CamillaDSP first/);
  installed = true;
  loopback = false;
  await assert.rejects(dspService.update(inst.id, { enabled: true, settings: settings() }), /loopback/);
  loopback = true;
  checkResult = { ok: false, error: 'unknown field' };
  await assert.rejects(dspService.update(inst.id, { enabled: true, settings: settings() }), err => {
    assert.equal(err.name, 'DspConfigRejectedError');
    return true;
  });
  assert.deepEqual(Object.keys(files).filter(f => f.includes('/dsp/') || f.endsWith('-dsp.service')), []);
  assert.equal((await dspService.get(inst.id)).enabled, false);
});

test('a sound change on a running DSP reloads it over the WebSocket only', async () => {
  const inst = await newInstance();
  await dspService.update(inst.id, { enabled: true, settings: settings() });
  calls.length = 0;
  const eq = [{ id: 'a', enabled: true, type: 'peaking', freq: 100, gain: -3, q: 1 }];
  await dspService.update(inst.id, { enabled: true, settings: settings({ eq }) });
  assert.deepEqual(wsCommands, [{ port: 18740, command: 'Reload' }]);
  assert.deepEqual(controls(), []);
  assert.match(files[`/etc/snapclient-manager/dsp/${inst.id}.yml`], /"Peaking"/);
});

test('when the reload fails the DSP unit is restarted instead', async () => {
  const inst = await newInstance();
  await dspService.update(inst.id, { enabled: true, settings: settings() });
  calls.length = 0;
  wsFails = true;
  await dspService.update(inst.id, { enabled: true, settings: settings({ channelMode: 'swap' }) });
  assert.deepEqual(controls(), [`${dspUnitName(inst.id)} restart`]);
});

test('a sample rate change restarts the DSP and reroutes the snapclient', async () => {
  const inst = await newInstance();
  await dspService.update(inst.id, { enabled: true, settings: settings() });
  calls.length = 0;
  await dspService.update(inst.id, { enabled: true, settings: settings({ samplerate: 96000 }) });
  assert.deepEqual(wsCommands, []);
  assert.deepEqual(controls(), [`${dspUnitName(inst.id)} restart`, `snapclient-manager-${inst.id}.service restart`]);
  assert.match(envOf(inst.id), /--sampleformat 96000:32:\* --latency 22"/);
});

test('a latency offset change reloads the DSP and reroutes the snapclient', async () => {
  const inst = await newInstance();
  await dspService.update(inst.id, { enabled: true, settings: settings() });
  calls.length = 0;
  await dspService.update(inst.id, { enabled: true, settings: settings({ latencyOffsetMs: 20 }) });
  assert.deepEqual(controls(), [`snapclient-manager-${inst.id}.service restart`]);
  assert.match(envOf(inst.id), /--latency 63"/);
});

test('disabling stops the DSP, removes its files, keeps the settings, and plays straight to the card', async () => {
  const inst = await newInstance();
  await dspService.update(inst.id, { enabled: true, settings: settings({ channelMode: 'left' }) });
  calls.length = 0;
  const view = await dspService.update(inst.id, { enabled: false, settings: settings({ channelMode: 'left' }) });
  assert.equal(view.enabled, false);
  assert.equal(view.settings.channelMode, 'left');
  assert.equal(files[`/etc/snapclient-manager/dsp/${inst.id}.yml`], undefined);
  assert.equal(files[`/etc/systemd/system/${dspUnitName(inst.id)}`], undefined);
  assert.match(envOf(inst.id), /-s hw:CARD=DAC,DEV=0 --hostID/);
  assert.doesNotMatch(envOf(inst.id), /Loopback/);
  assert.deepEqual(controls(), [
    `${dspUnitName(inst.id)} stop`,
    `${dspUnitName(inst.id)} disable`,
    `snapclient-manager-${inst.id}.service restart`,
  ]);
});

test('saving while disabled stores settings and touches nothing', async () => {
  const inst = await newInstance();
  await dspService.update(inst.id, { enabled: false, settings: settings({ channelMode: 'mono' }) });
  assert.deepEqual(calls, []);
  assert.equal((await dspService.get(inst.id)).settings.channelMode, 'mono');
});

test('instance hooks: delete removes the DSP, control follows the instance, update rewrites the config', async () => {
  const inst = await newInstance();
  await dspService.update(inst.id, { enabled: true, settings: settings() });

  calls.length = 0;
  await dspService.onInstanceControlled(inst.id, 'stop');
  assert.deepEqual(controls(), [`${dspUnitName(inst.id)} stop`]);

  calls.length = 0;
  db.prepare('UPDATE snapclient_instances SET soundcard = ? WHERE id = ?').run('hw:CARD=USB,DEV=0', inst.id);
  await dspService.onInstanceUpdated(inst.id);
  assert.match(files[`/etc/snapclient-manager/dsp/${inst.id}.yml`], /hw:CARD=USB,DEV=0/);
  assert.deepEqual(controls(), [`${dspUnitName(inst.id)} restart`]);

  calls.length = 0;
  await dspService.onInstanceDeleted(inst.id);
  assert.deepEqual(controls(), [`${dspUnitName(inst.id)} stop`, `${dspUnitName(inst.id)} disable`]);
  assert.equal(db.prepare('SELECT * FROM dsp_settings WHERE instance_id = ?').get(inst.id), undefined);
});

test('instance hooks do nothing for a zone without DSP', async () => {
  const inst = await newInstance();
  await dspService.onInstanceControlled(inst.id, 'restart');
  await dspService.onInstanceUpdated(inst.id);
  await dspService.onInstanceDeleted(inst.id);
  assert.deepEqual(calls, []);
});

test('summaries report DSP per instance', async () => {
  const a = await newInstance();
  const b = await newInstance();
  await dspService.update(a.id, { enabled: true, settings: settings() });
  assert.deepEqual(await dspService.summaries([a.id, b.id]), {
    [a.id]: { enabled: true, status: 'active' },
    [b.id]: { enabled: false, status: 'disabled' },
  });
});

test('volume and mute go over the WebSocket; refused when DSP is off or down', async () => {
  const inst = await newInstance();
  await assert.rejects(dspService.setVolume(inst.id, -10), /DSP is off/);
  await dspService.update(inst.id, { enabled: true, settings: settings() });
  wsCommands = [];
  assert.equal(await dspService.setVolume(inst.id, -12.5), true);
  assert.equal(await dspService.setMute(inst.id, true), true);
  assert.deepEqual(wsCommands, [
    { port: 18740, command: { SetVolume: -12.5 } },
    { port: 18740, command: { SetMute: true } },
  ]);
  wsFails = true;
  await assert.rejects(dspService.setVolume(inst.id, 0), /not running/);
});

test('live state: not running when DSP is off, read from the DSP port when on', async () => {
  const inst = await newInstance();
  assert.equal((await dspService.getLive(inst.id)).running, false);
  await dspService.update(inst.id, { enabled: true, settings: settings() });
  assert.deepEqual(await dspService.getLive(inst.id), { running: true, state: 'Running', port: 18740 });
});

test('reconcile rewrites stale files and restarts only what changed', async () => {
  const inst = await newInstance();
  await dspService.update(inst.id, { enabled: true, settings: settings() });

  calls.length = 0;
  await dspService.reconcile();
  assert.deepEqual(controls(), [], 'nothing changed, nothing restarted');

  files[`/etc/snapclient-manager/dsp/${inst.id}.yml`] = 'old format';
  files[`/etc/snapclient-manager/${inst.id}.env`] = 'old env';
  calls.length = 0;
  await dspService.reconcile();
  assert.deepEqual(controls(), [`${dspUnitName(inst.id)} restart`, `snapclient-manager-${inst.id}.service restart`]);
  assert.match(envOf(inst.id), /Loopback/);
});

test('reconcile drops rows of instances that no longer exist', async () => {
  db.prepare("INSERT INTO dsp_settings (instance_id, enabled, subdevice, settings) VALUES ('ghost', 1, 7, '{}')").run();
  await dspService.reconcile();
  assert.equal(db.prepare("SELECT * FROM dsp_settings WHERE instance_id = 'ghost'").get(), undefined);
});

test('presets: create, list sorted, rename, duplicate names refused, delete', () => {
  const sound = { ...defaultDspSettings() };
  delete sound.samplerate;
  delete sound.chunksize;
  delete sound.latencyOffsetMs;
  const b = dspService.createPreset('bass cut', { ...sound, channelMode: 'mono' });
  const a = dspService.createPreset('Arena', sound);
  assert.deepEqual(dspService.listPresets().map(p => p.name), ['Arena', 'bass cut']);
  assert.equal(b.settings.channelMode, 'mono');
  assert.equal('samplerate' in b.settings, false);
  assert.throws(() => dspService.createPreset('ARENA', sound), /already exists/);
  assert.equal(dspService.updatePreset(b.id, 'Bass cut', sound).name, 'Bass cut');
  assert.throws(() => dspService.updatePreset(b.id, 'arena', sound), /already exists/);
  assert.equal(dspService.updatePreset('nope', 'x', sound), null);
  assert.equal(dspService.deletePreset(a.id), true);
  assert.equal(dspService.deletePreset(a.id), false);
});

test('the DSP unit is sandboxed and runs as snapaudio', () => {
  const unit = buildDspServiceContent({ id: 'abc', name: 'Kitchen' }, 2, '/usr/local/bin/camilladsp');
  assert.match(unit, /^ExecStart=\/usr\/local\/bin\/camilladsp -p 18742 -a 127\.0\.0\.1 -s \/var\/lib\/snapcast-dsp\/abc\.yml -l warn \/etc\/snapclient-manager\/dsp\/abc\.yml$/m);
  for (const line of ['User=snapaudio', 'Group=audio', 'NoNewPrivileges=yes', 'ProtectSystem=strict', 'StateDirectory=snapcast-dsp', 'Before=snapclient-manager-abc.service']) {
    assert.match(unit, new RegExp(`^${line.replace(/[.]/g, '\\.')}$`, 'm'));
  }
});

async function newPhysicalInstance(port = `1.${counter + 2}`) {
  const inst = await newInstance('hw:2,0');
  db.prepare('UPDATE snapclient_instances SET output_path = ?, output_dev = ? WHERE id = ?').run(
    `platform-xhci-hcd.0-usb-0:${port}:1.0`,
    0,
    inst.id,
  );
  return inst;
}

test('physical port: the DSP unit resolves the port through the launcher on every start', async () => {
  const inst = await newPhysicalInstance('1.2');
  const checked = [];
  restores.push(stub(camillaDspService, 'checkConfig', async (text: string) => (checked.push(text), { ok: true })));
  await dspService.update(inst.id, { enabled: true, settings: settings() });

  const unit = files[`/etc/systemd/system/${dspUnitName(inst.id)}`];
  assert.match(unit, /^ExecStart=\/.*\/scripts\/snapclient-launch\.sh$/m);
  assert.match(unit, /^Environment="SNAPCLIENT_BIN=\/.*\/scripts\/camilladsp-run\.sh"$/m);
  assert.match(unit, /^Environment="SNAPCLIENT_OUTPUT_PATH=platform-xhci-hcd\.0-usb-0:1\.2:1\.0"$/m);
  assert.match(unit, /^Environment="SNAPCLIENT_OUTPUT_DEV=0"$/m);
  assert.match(unit, new RegExp(`^Environment="CAMILLA_TEMPLATE=/etc/snapclient-manager/dsp/${inst.id}\\.yml"$`, 'm'));
  assert.match(unit, /^Environment="CAMILLA_OPTS=-p 18740 -a 127\.0\.0\.1 -s \/var\/lib\/snapcast-dsp\/.*\.yml -l warn"$/m);
  assert.match(unit, new RegExp(`^RuntimeDirectory=snapclient-manager/${inst.id}-dsp$`, 'm'));
  assert.match(unit, /^RestartPreventExitStatus=2 3$/m);

  // Stored with the placeholder; checked with the PCM the port had at save time.
  assert.match(files[`/etc/snapclient-manager/dsp/${inst.id}.yml`], /"device":\s*"@OUTPUT_PCM@"/);
  assert.match(checked[0], /"device":\s*"hw:2,0"/);
  assert.doesNotMatch(checked[0], /@OUTPUT_PCM@/);

  // snapclient itself plays to the loopback, not through the port launcher.
  assert.match(envOf(inst.id), /-s hw:CARD=Loopback,DEV=1,SUBDEV=0 /);
  assert.match(files[`/etc/systemd/system/snapclient-manager-${inst.id}.service`], /^ExecStart=\/usr\/bin\/snapclient \$SNAPCLIENT_OPTS$/m);
});

test('physical port: when the DSP cannot take a sound change live it is restarted, never told to reload its stale copy', async () => {
  const inst = await newPhysicalInstance();
  await dspService.update(inst.id, { enabled: true, settings: settings() });
  calls.length = 0;
  wsFails = true;
  await dspService.update(inst.id, { enabled: true, settings: settings({ channelMode: 'swap' }) });
  assert.deepEqual(wsCommands, [{ port: 18740, command: 'GetConfigJson' }]);
  assert.deepEqual(controls(), [`${dspUnitName(inst.id)} restart`]);
});

test('physical port: moving the zone to another port rewrites and restarts the DSP unit', async () => {
  const inst = await newPhysicalInstance();
  await dspService.update(inst.id, { enabled: true, settings: settings() });
  calls.length = 0;
  db.prepare('UPDATE snapclient_instances SET output_path = ? WHERE id = ?').run('platform-xhci-hcd.0-usb-0:9.9:1.0', inst.id);
  await dspService.onInstanceUpdated(inst.id);
  assert.match(files[`/etc/systemd/system/${dspUnitName(inst.id)}`], /SNAPCLIENT_OUTPUT_PATH=platform-xhci-hcd\.0-usb-0:9\.9:1\.0/);
  assert.deepEqual(controls(), [`${dspUnitName(inst.id)} restart`]);
});

test('output mode: CamillaDSP plays through the mode device; snapclient stays plain stereo', async () => {
  const inst = await newInstance('hw:CARD=DAC,DEV=0');
  db.prepare("UPDATE snapclient_instances SET output_mode = 'mono' WHERE id = ?").run(inst.id);
  await dspService.update(inst.id, { enabled: true, settings: settings() });
  assert.match(files[`/etc/snapclient-manager/dsp/${inst.id}.yml`], /"device":\s*"snapmgr_mono:CARD=DAC,DEV=0"/);
  assert.match(envOf(inst.id), /-s hw:CARD=Loopback,DEV=1,SUBDEV=\d+ /);
  assert.doesNotMatch(envOf(inst.id), /snapmgr_/);
});

test('output mode on a physical port reaches the DSP unit', async () => {
  const inst = await newPhysicalInstance();
  db.prepare("UPDATE snapclient_instances SET output_mode = 'balanced' WHERE id = ?").run(inst.id);
  await dspService.update(inst.id, { enabled: true, settings: settings() });
  assert.match(files[`/etc/systemd/system/${dspUnitName(inst.id)}`], /^Environment="SNAPCLIENT_OUTPUT_MODE=balanced"$/m);
});

/** A running DSP: answers GetConfigJson with `config` and records SetConfigJson. */
function fakeRunning(config: any) {
  const sent: any[] = [];
  restores.push(
    stub(wsModule, 'sendCommand', async (port: number, command: any) => {
      if (command === 'GetConfigJson') return JSON.stringify(config);
      sent.push({ port, config: JSON.parse(command.SetConfigJson) });
      return undefined;
    }),
  );
  return sent;
}

const eqBand = (gain: number, id = 'a') => ({ id, enabled: true, type: 'peaking', freq: 100, gain, q: 1 });

test('preview plays a draft on the running devices, and stores nothing', async () => {
  const inst = await newPhysicalInstance();
  await dspService.update(inst.id, { enabled: true, settings: settings() });
  const before = { ...files };
  calls.length = 0;
  const devices = { samplerate: 48000, playback: { type: 'Alsa', device: 'hw:7,0' } };
  const sent = fakeRunning({ devices, pipeline: [] });

  assert.equal(await dspService.preview(inst.id, settings({ eq: [eqBand(-3)], samplerate: 96000 })), true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].port, 18740);
  assert.deepEqual(sent[0].config.devices, devices);
  assert.equal(sent[0].config.filters.eq_1.parameters.gain, -3);
  assert.deepEqual(calls, []);
  assert.deepEqual(files, before);
  assert.deepEqual((await dspService.get(inst.id)).settings, defaultDspSettings());
});

test('previews of one zone reach CamillaDSP in the order they were asked for', async () => {
  const inst = await newInstance();
  await dspService.update(inst.id, { enabled: true, settings: settings() });
  const gains: number[] = [];
  let reads = 0;
  restores.push(
    stub(wsModule, 'sendCommand', async (_port: number, command: any) => {
      if (command === 'GetConfigJson') {
        // The first read is the slowest: unqueued, its draft would land last.
        await new Promise(r => setTimeout(r, reads++ === 0 ? 30 : 0));
        return '{"devices":{}}';
      }
      gains.push(JSON.parse(command.SetConfigJson).filters.eq_1.parameters.gain);
    }),
  );
  await Promise.all([-1, -2, -3].map(g => dspService.preview(inst.id, settings({ eq: [eqBand(g)] }))));
  assert.deepEqual(gains, [-1, -2, -3]);
});

test('preview: unknown zone, DSP off, not running, idle, and rejected drafts', async () => {
  assert.equal(await dspService.preview('nope', settings()), false);
  const inst = await newInstance();
  await assert.rejects(dspService.preview(inst.id, settings()), /DSP is off/);
  await dspService.update(inst.id, { enabled: true, settings: settings() });
  wsFails = true;
  await assert.rejects(dspService.preview(inst.id, settings()), { name: 'DspConflictError', message: 'DSP is not running' });
  // An active config of `null`: CamillaDSP is up, but not processing.
  fakeRunning(null);
  await assert.rejects(dspService.preview(inst.id, settings()), { name: 'DspConflictError' });
  restores.push(
    stub(wsModule, 'sendCommand', async (_port: number, command: any) => {
      if (command === 'GetConfigJson') return '{"devices":{}}';
      throw new wsModule.CamillaError('SetConfigJson', { ConfigValidationError: 'bad freq' });
    }),
  );
  await assert.rejects(dspService.preview(inst.id, settings()), err => {
    assert.equal(err.name, 'DspConfigRejectedError');
    assert.match(err.message, /bad freq/);
    return true;
  });
});

test('physical port: saving a sound change on a running DSP does not restart it', async () => {
  const inst = await newPhysicalInstance();
  await dspService.update(inst.id, { enabled: true, settings: settings() });
  calls.length = 0;
  const sent = fakeRunning({ devices: { playback: { device: 'hw:7,0' } } });
  await dspService.update(inst.id, { enabled: true, settings: settings({ channelMode: 'swap' }) });
  assert.equal(sent.length, 1);
  assert.ok(sent[0].config.mixers.channel_mode);
  assert.deepEqual(controls(), []);
  assert.match(files[`/etc/snapclient-manager/dsp/${inst.id}.yml`], /channel_mode/);
});

test('room EQ preserves levels, applies independent filters and rejects a stale retry', async () => {
  const a = await newInstance();
  const b = await newInstance();
  const band = { id: 'existing', enabled: true, type: 'peaking', freq: 100, gain: 5, q: 4 };
  const changes = [
    { id: a.id, before: settings({ eq: [band] }), bands: [{ ...band, id: 'north', gain: -4 }] },
    { id: b.id, before: settings(), bands: [{ ...band, id: 'south', freq: 160, gain: -3 }] },
  ];
  for (const change of changes) {
    await dspService.update(change.id, { enabled: true, settings: change.before });
  }
  await dspService.saveCalibration(changes);
  await assert.rejects(dspService.saveCalibration(changes), /settings changed/);
  const first = await dspService.get(a.id);
  const second = await dspService.get(b.id);
  assert.deepEqual(first.settings.eq, [band, ...changes[0].bands]);
  assert.equal(first.settings.preampMode, 'manual');
  assert.equal(first.settings.preampDb, -5);
  assert.deepEqual(second.settings.eq, changes[1].bands);
  assert.equal(second.settings.preampMode, 'auto');
});

test('alignment without EQ cuts preserves channel differences, preamp and existing filters', async () => {
  const {id} = await newInstance();
  const before = settings();
  before.channels[0].delayMs = 2.5;
  before.channels[1].invert = true;
  await dspService.update(id, { enabled:true, settings:before });
  const alignment = { delayMs:1.5, flip:true, allpass:{id:'phase',freq:85,q:2} };
  await dspService.saveCalibration([{id,before,bands:[],alignment}]);
  const after = (await dspService.get(id)).settings;
  assert.deepEqual(after.channels.map(c => [c.delayMs,c.invert]), [[4,true],[1.5,false]]);
  assert.equal(after.preampMode,before.preampMode);
  assert.deepEqual(after.eq,[{...alignment.allpass,type:'allpass',gain:0,enabled:true}]);
  await assert.rejects(dspService.saveCalibration([{id,before,bands:[],alignment}]), /settings changed/);
  after.channels[0].delayMs = 499;
  await dspService.update(id, { enabled:true, settings:after });
  await assert.rejects(dspService.saveCalibration([{id,before:after,bands:[],alignment}]), /500 ms/);
});

test('room EQ rolls back earlier outputs if the next DSP rejects its filters', async () => {
  const a = await newInstance();
  const b = await newInstance();
  const changes = [a,b].map(({id}) => ({
    id, before: settings(),
    bands: [{ id: 'cut', enabled: true, type: 'peaking', freq: 80, gain: -4, q: 4 }],
  }));
  for (const change of changes) {
    await dspService.update(change.id, { enabled: true, settings: change.before });
  }
  let count = 0;
  const restoreCheck = stub(camillaDspService, 'checkConfig', async () =>
    ++count === 2 ? { ok: false, error: 'refused' } : { ok: true });
  try {
    await assert.rejects(dspService.saveCalibration(changes), /refused/);
    assert.deepEqual((await dspService.get(a.id)).settings, settings());
    assert.deepEqual((await dspService.get(b.id)).settings, settings());
    assert.equal(count, 3);
  } finally {
    restoreCheck();
  }
});
