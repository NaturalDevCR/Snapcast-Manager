// eslint-disable-next-line @typescript-eslint/ban-ts-comment -- deliberate, see explanation below
// @ts-nocheck
//
// Why: see server/src/platform/systemd.test.ts's identical header for the
// full investigation into the `node --test --import ts-node/register`
// parameter-type-stripping bug this pragma works around. This file's
// mocking helpers (stubModuleFn) bind parameterized functions to
// module-exports properties, which hits the same bug. Correctness is
// independently confirmed with real type-checking via:
//   npx tsc --noEmit --strict --target es2020 --module commonjs \
//     --esModuleInterop --skipLibCheck src/services/snapclientInstances.test.ts
// This does not affect `npm run build` (test files are excluded from
// tsconfig's project) or the production `services/snapclientInstances.ts` /
// `routes/snapclientInstances.ts` files, which have no such pragma.
//
// DB isolation: `services/snapclientInstances.ts` imports the real
// `../database` singleton (better-sqlite3), which reads `process.env.DB_PATH`
// at module-load time. This file sets DB_PATH to a fresh temp file BEFORE
// importing `../services/snapclientInstances` -- see pipeSources.test.ts's
// header (Task 6-7) for why textual placement of the assignment before the
// `import` statement is sufficient here (TS compiles `import` to a
// `require()` emitted at the same source position, not hoisted).
//
// Mocking pattern: identical to pipeSources.test.ts (Tasks 6-7) --
// plain property reassignment on the imported module namespace objects for
// `platform/exec.ts`'s `run()`/`needsSudo()`, `platform/systemd.ts`'s
// `control()`/`activeState()`/`daemonReload()`/`logs()`, and
// `platform/files.ts`'s `installPrivilegedFile()`, restored in a
// try/finally after each test.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'path';
import * as os from 'os';

const tmpDbPath = path.join(os.tmpdir(), `snapclientinstances-test-${process.pid}-${Date.now()}.db`);
process.env.DB_PATH = tmpDbPath;
process.env.NODE_ENV = 'test';

import { snapclientInstanceService, SnapclientInstanceService, OutputSelectionError, ToneError, buildEnvContent, buildServiceContent } from '../services/snapclientInstances';
import { FakeAlsa } from '../test-support/fakeAlsa';
import { ALSA_CONF, LAUNCHER_PATH } from '../services/snapclientOutputs';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'fs';
import * as execModule from '../platform/exec';
import * as systemdModule from '../platform/systemd';
import * as filesModule from '../platform/files';
import db from '../database';

// ---- generic module-function stubbing (same pattern as pipeSources.test.ts) ----

function stubModuleFn(mod: any, key: string, impl: (...args: any[]) => any): () => void {
  const original = mod[key];
  mod[key] = impl;
  return () => {
    mod[key] = original;
  };
}

type Call = { kind: string; args: any[] };

/** Stubs run(), needsSudo(), control(), daemonReload(), activeState(), logs(),
 * and installPrivilegedFile() all at once, recording every call into `calls`. */
function stubAllPlatformCalls(calls: Call[], opts: { needsSudo?: boolean } = {}): () => void {
  const restores = [
    stubModuleFn(execModule, 'run', async (bin: string, args: string[]) => {
      calls.push({ kind: 'exec.run', args: [bin, args] });
      return { stdout: '', stderr: '' };
    }),
    stubModuleFn(execModule, 'needsSudo', () => opts.needsSudo ?? false),
    stubModuleFn(systemdModule, 'control', async (unit: string, action: string) => {
      calls.push({ kind: 'systemd.control', args: [unit, action] });
    }),
    stubModuleFn(systemdModule, 'daemonReload', async () => {
      calls.push({ kind: 'systemd.daemonReload', args: [] });
    }),
    stubModuleFn(systemdModule, 'activeState', async (unit: string) => {
      calls.push({ kind: 'systemd.activeState', args: [unit] });
      return 'inactive';
    }),
    stubModuleFn(systemdModule, 'isActive', async (unit: string) => {
      calls.push({ kind: 'systemd.isActive', args: [unit] });
      return false;
    }),
    stubModuleFn(systemdModule, 'logs', async (unit: string, lines: number) => {
      calls.push({ kind: 'systemd.logs', args: [unit, lines] });
      return '';
    }),
    stubModuleFn(filesModule, 'installPrivilegedFile', async (destPath: string, content: string, fileOpts: any) => {
      calls.push({ kind: 'files.installPrivilegedFile', args: [destPath, content, fileOpts] });
    }),
  ];
  return () => restores.forEach(r => r());
}

let nameCounter = 0;
function uniqueName(prefix: string): string {
  nameCounter += 1;
  return `${prefix}-${nameCounter}-${Date.now()}`;
}

async function createTestInstance(overrides: Partial<any> = {}) {
  const calls: Call[] = [];
  const restore = stubAllPlatformCalls(calls);
  try {
    return await snapclientInstanceService.createInstance({
      name: uniqueName('test-instance'),
      host: '127.0.0.1',
      port: 1704,
      soundcard: 'hw:CARD=PCH,DEV=0',
      ...overrides,
    });
  } finally {
    restore();
  }
}

// ============================================================================
// THE CRITICAL FIX: every function that takes an `id` and does something
// privileged with it must resolve the id against the database FIRST. An id
// that doesn't correspond to a real row -- whether injection-shaped or just
// a plausible-looking nonexistent one -- must never reach a platform-layer
// call. See services/snapclientInstances.ts's getRow()/header for the
// rationale.
// ============================================================================

test('deleteInstance() with an injection-shaped, nonexistent id reports not-found and calls NO platform function', async () => {
  const calls: Call[] = [];
  const restore = stubAllPlatformCalls(calls);
  try {
    const injectionId = '; rm -rf / #';
    const result = await snapclientInstanceService.deleteInstance(injectionId);
    assert.equal(result, false, 'deleteInstance() must report not-found (false) for a nonexistent id');
    assert.equal(calls.length, 0, `expected zero platform calls, got: ${JSON.stringify(calls)}`);
  } finally {
    restore();
  }
});

test('deleteInstance() with a plausible-but-nonexistent real-looking id reports not-found and calls NO platform function', async () => {
  const calls: Call[] = [];
  const restore = stubAllPlatformCalls(calls);
  try {
    const result = await snapclientInstanceService.deleteInstance('inst-9999999999');
    assert.equal(result, false);
    assert.equal(calls.length, 0, `expected zero platform calls, got: ${JSON.stringify(calls)}`);
  } finally {
    restore();
  }
});

test('controlInstance() with an injection-shaped, nonexistent id reports not-found and calls NO platform function', async () => {
  const calls: Call[] = [];
  const restore = stubAllPlatformCalls(calls);
  try {
    const injectionId = '; rm -rf / #';
    const result = await snapclientInstanceService.controlInstance(injectionId, 'start');
    assert.equal(result, false);
    assert.equal(calls.length, 0, `expected zero platform calls, got: ${JSON.stringify(calls)}`);
  } finally {
    restore();
  }
});

test('controlInstance() with a plausible-but-nonexistent real-looking id reports not-found and calls NO platform function', async () => {
  const calls: Call[] = [];
  const restore = stubAllPlatformCalls(calls);
  try {
    const result = await snapclientInstanceService.controlInstance('inst-9999999999', 'restart');
    assert.equal(result, false);
    assert.equal(calls.length, 0, `expected zero platform calls, got: ${JSON.stringify(calls)}`);
  } finally {
    restore();
  }
});

test('getInstanceStatus() with an injection-shaped, nonexistent id returns null and calls NO platform function', async () => {
  const calls: Call[] = [];
  const restore = stubAllPlatformCalls(calls);
  try {
    const injectionId = '; rm -rf / #';
    const result = await snapclientInstanceService.getInstanceStatus(injectionId);
    assert.equal(result, null);
    assert.equal(calls.length, 0, `expected zero platform calls, got: ${JSON.stringify(calls)}`);
  } finally {
    restore();
  }
});

test('getInstanceStatus() with a plausible-but-nonexistent real-looking id returns null and calls NO platform function', async () => {
  const calls: Call[] = [];
  const restore = stubAllPlatformCalls(calls);
  try {
    const result = await snapclientInstanceService.getInstanceStatus('inst-9999999999');
    assert.equal(result, null);
    assert.equal(calls.length, 0, `expected zero platform calls, got: ${JSON.stringify(calls)}`);
  } finally {
    restore();
  }
});

test('getInstanceLogs() with an injection-shaped, nonexistent id returns null and calls NO platform function', async () => {
  const calls: Call[] = [];
  const restore = stubAllPlatformCalls(calls);
  try {
    const injectionId = '; rm -rf / #';
    const result = await snapclientInstanceService.getInstanceLogs(injectionId);
    assert.equal(result, null);
    assert.equal(calls.length, 0, `expected zero platform calls, got: ${JSON.stringify(calls)}`);
  } finally {
    restore();
  }
});

test('getInstanceLogs() with a plausible-but-nonexistent real-looking id returns null and calls NO platform function', async () => {
  const calls: Call[] = [];
  const restore = stubAllPlatformCalls(calls);
  try {
    const result = await snapclientInstanceService.getInstanceLogs('inst-9999999999');
    assert.equal(result, null);
    assert.equal(calls.length, 0, `expected zero platform calls, got: ${JSON.stringify(calls)}`);
  } finally {
    restore();
  }
});

test('updateInstance() with a nonexistent id still returns null (pre-existing convention, unchanged)', async () => {
  const calls: Call[] = [];
  const restore = stubAllPlatformCalls(calls);
  try {
    const result = await snapclientInstanceService.updateInstance('; rm -rf / #', { name: 'x' });
    assert.equal(result, null);
    assert.equal(calls.length, 0, `expected zero platform calls, got: ${JSON.stringify(calls)}`);
  } finally {
    restore();
  }
});

// ============================================================================
// Success paths: a REAL existing instance id resolves and calls the expected
// platform function(s) with the correctly-derived unit name.
// ============================================================================

test('deleteInstance() on a real instance stops, disables, removes both files (via rm argv), daemon-reloads, and returns true', async () => {
  const instance = await createTestInstance();
  const calls: Call[] = [];
  const restore = stubAllPlatformCalls(calls);
  try {
    const result = await snapclientInstanceService.deleteInstance(instance.id);
    assert.equal(result, true);

    const unit = `snapclient-manager-${instance.id}.service`;
    const controlCalls = calls.filter(c => c.kind === 'systemd.control').map(c => c.args);
    assert.deepEqual(controlCalls, [[unit, 'stop'], [unit, 'disable']]);

    const rmCalls = calls.filter(c => c.kind === 'exec.run' && c.args[0] === 'rm');
    assert.equal(rmCalls.length, 2);
    assert.deepEqual(
      rmCalls.map(c => c.args[1]).sort(),
      [
        ['-f', `/etc/snapclient-manager/${instance.id}.env`],
        ['-f', `/etc/systemd/system/snapclient-manager-${instance.id}.service`],
      ].sort(),
    );

    assert.equal(calls.filter(c => c.kind === 'systemd.daemonReload').length, 1);

    const row = db.prepare('SELECT * FROM snapclient_instances WHERE id = ?').get(instance.id);
    assert.equal(row, undefined, 'the DB row must be gone after a successful delete');
  } finally {
    restore();
  }
});

test('controlInstance() on a real instance calls systemd.control() with the derived unit name and returns true', async () => {
  const instance = await createTestInstance();
  const calls: Call[] = [];
  const restore = stubAllPlatformCalls(calls);
  try {
    const result = await snapclientInstanceService.controlInstance(instance.id, 'restart');
    assert.equal(result, true);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], {
      kind: 'systemd.control',
      args: [`snapclient-manager-${instance.id}.service`, 'restart'],
    });
  } finally {
    restore();
  }
});

test('getInstanceStatus() on a real instance calls systemd.activeState() with the derived unit name', async () => {
  const instance = await createTestInstance();
  const restoreActiveState = stubModuleFn(systemdModule, 'activeState', async (unit: string) => {
    assert.equal(unit, `snapclient-manager-${instance.id}.service`);
    return 'active';
  });
  try {
    const status = await snapclientInstanceService.getInstanceStatus(instance.id);
    assert.equal(status, 'active');
  } finally {
    restoreActiveState();
  }
});

test('getInstanceLogs() on a real instance calls systemd.logs() with the derived unit name and 100 lines', async () => {
  const instance = await createTestInstance();
  const calls: Call[] = [];
  const restore = stubAllPlatformCalls(calls);
  try {
    const result = await snapclientInstanceService.getInstanceLogs(instance.id);
    assert.equal(result, '');
    const logsCalls = calls.filter(c => c.kind === 'systemd.logs');
    assert.equal(logsCalls.length, 1);
    assert.deepEqual(logsCalls[0].args, [`snapclient-manager-${instance.id}.service`, 100]);
  } finally {
    restore();
  }
});

test('updateInstance() on a real instance writes files via installPrivilegedFile and restarts the unit', async () => {
  const instance = await createTestInstance();
  const calls: Call[] = [];
  const restore = stubAllPlatformCalls(calls);
  try {
    const result = await snapclientInstanceService.updateInstance(instance.id, { host: '192.168.1.50' });
    assert.ok(result);
    assert.equal(result!.host, '192.168.1.50');

    const restartCalls = calls.filter(c => c.kind === 'systemd.control' && c.args[1] === 'restart');
    assert.equal(restartCalls.length, 1);
    assert.equal(restartCalls[0].args[0], `snapclient-manager-${instance.id}.service`);

    const installCalls = calls.filter(c => c.kind === 'files.installPrivilegedFile');
    assert.equal(installCalls.length, 2);
  } finally {
    restore();
  }
});

// ============================================================================
// randomUUID(): createInstance() must no longer generate colliding
// `inst-${Date.now()}` ids.
// ============================================================================

test('createInstance() generates a randomUUID-format id, not inst-<timestamp>', async () => {
  const instance = await createTestInstance();
  const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  assert.match(instance.id, uuidRe, `expected a UUID-format id, got: ${instance.id}`);
  assert.ok(!instance.id.startsWith('inst-'), 'must not use the old colliding inst-<timestamp> scheme');
});

test('createInstance() called twice in immediate succession never collides on id', async () => {
  const a = await createTestInstance();
  const b = await createTestInstance();
  assert.notEqual(a.id, b.id);
});

// ============================================================================
// installPrivilegedFile migration: writeFiles()/removeFiles() must go
// through platform/files.ts's installPrivilegedFile / platform/exec.ts's
// run(), never a predictable /tmp path + mv + chmod.
// ============================================================================

test('createInstance() writes the env and service files via installPrivilegedFile with correct destination/content/mode', async () => {
  const calls: Call[] = [];
  const restore = stubAllPlatformCalls(calls);
  try {
    const name = uniqueName('write-files-test');
    const instance = await snapclientInstanceService.createInstance({
      name,
      host: '127.0.0.1',
      port: 1704,
      soundcard: 'hw:CARD=PCH,DEV=0',
    });

    const installCalls = calls.filter(c => c.kind === 'files.installPrivilegedFile');
    assert.equal(installCalls.length, 2);

    const envCall = installCalls.find(c => c.args[0] === `/etc/snapclient-manager/${instance.id}.env`);
    assert.ok(envCall, 'expected an installPrivilegedFile call for the env file');
    assert.ok(envCall!.args[1].includes(instance.host));
    assert.deepEqual(envCall!.args[2], { mode: 0o644 });

    const svcCall = installCalls.find(
      c => c.args[0] === `/etc/systemd/system/snapclient-manager-${instance.id}.service`,
    );
    assert.ok(svcCall, 'expected an installPrivilegedFile call for the service file');
    assert.ok(svcCall!.args[1].includes(name));
    assert.deepEqual(svcCall!.args[2], { mode: 0o644 });
  } finally {
    restore();
  }
});

test('snapclient instance units run as snapaudio', async () => {
  const calls: Call[] = [];
  const restore = stubAllPlatformCalls(calls);
  try {
    const instance = await snapclientInstanceService.createInstance({
      name: uniqueName('unprivileged-client'),
      host: '127.0.0.1',
      port: 1704,
      soundcard: 'hw:CARD=PCH,DEV=0',
    });

    const svcCall = calls.find(
      c => c.kind === 'files.installPrivilegedFile'
        && c.args[0] === `/etc/systemd/system/snapclient-manager-${instance.id}.service`,
    );
    assert.match(svcCall!.args[1], /^User=snapaudio$/m);
    assert.match(svcCall!.args[1], /^Group=audio$/m);
  } finally {
    restore();
  }
});

test('deleteInstance() removes both files via run("rm", argv) -- never a shell string', async () => {
  const instance = await createTestInstance();
  const calls: Call[] = [];
  const restore = stubAllPlatformCalls(calls);
  try {
    await snapclientInstanceService.deleteInstance(instance.id);
    const rmCalls = calls.filter(c => c.kind === 'exec.run' && c.args[0] === 'rm');
    assert.equal(rmCalls.length, 2);
    for (const c of rmCalls) {
      assert.ok(Array.isArray(c.args[1]));
      for (const a of c.args[1]) {
        assert.equal(typeof a, 'string');
        assert.ok(!a.includes('`'), 'argv element must never contain a backtick-templated shell string');
      }
    }
  } finally {
    restore();
  }
});

test('deleteInstance() applies sudo to the rm calls via argv (not string concatenation) when needsSudo() is true', async () => {
  const instance = await createTestInstance();
  const calls: Call[] = [];
  const restore = stubAllPlatformCalls(calls, { needsSudo: true });
  try {
    await snapclientInstanceService.deleteInstance(instance.id);
    const sudoRmCalls = calls.filter(c => c.kind === 'exec.run' && c.args[0] === 'sudo' && c.args[1][0] === 'rm');
    assert.equal(sudoRmCalls.length, 2);
  } finally {
    restore();
  }
});

// ============================================================================
// ALSA / audio-device exec calls: argv arrays via platform/exec.ts's run(),
// never a shell string built with template interpolation.
// ============================================================================

test('listAudioDevices() calls run("aplay", ["-l"]) and run("cat", [...]) via argv, never a shell string', async () => {
  const calls: Call[] = [];
  const restoreRun = stubModuleFn(execModule, 'run', async (bin: string, args: string[]) => {
    calls.push({ kind: 'exec.run', args: [bin, args] });
    return { stdout: '', stderr: '' };
  });
  try {
    await snapclientInstanceService.listAudioDevices();
    const aplayCalls = calls.filter(c => c.args[0] === 'aplay');
    assert.equal(aplayCalls.length, 1);
    assert.deepEqual(aplayCalls[0].args[1], ['-l']);

    const catCalls = calls.filter(c => c.args[0] === 'cat');
    assert.equal(catCalls.length, 2);
    const catPaths = catCalls.map(c => c.args[1][0]).sort();
    assert.deepEqual(catPaths, ['/proc/asound/cards', '/proc/asound/pcm']);
  } finally {
    restoreRun();
  }
});

test('postInstallSetup() calls systemd.control() for the fixed snapclient.service unit, never a template string', async () => {
  const calls: Call[] = [];
  const restore = stubAllPlatformCalls(calls);
  try {
    await snapclientInstanceService.postInstallSetup();
    const controlCalls = calls.filter(c => c.kind === 'systemd.control').map(c => c.args);
    assert.deepEqual(controlCalls, [
      ['snapclient.service', 'stop'],
      ['snapclient.service', 'disable'],
    ]);
  } finally {
    restore();
  }
});

// ============================================================================
// Physical output ports (docs/superpowers/specs/2026-12-02-physical-output-paths-design.md)
// ============================================================================

const APPLE = 'USB-C to 3.5mm Headphone Jack Adapter';
const PORT_A = 'pci-0000:00:14.0-usb-0:1.2:1.0';
const PORT_B = 'pci-0000:00:14.0-usb-0:1.3:1.0';

function twoDacs(): FakeAlsa {
  return new FakeAlsa()
    .addCard({ number: 1, id: 'A', name: APPLE, playback: [{ device: 0, name: 'USB Audio' }] })
    .addCard({ number: 2, id: 'A_1', name: APPLE, playback: [{ device: 0, name: 'USB Audio' }] })
    .link(PORT_A, 1)
    .link(PORT_A.replace('-usb-', '-usbv2-'), 1)
    .link(PORT_B, 2);
}

const legacyInstance = {
  id: '11111111-2222-3333-4444-555555555555',
  name: 'Spa 1',
  host: '192.168.1.10',
  port: 1704,
  soundcard: 'hw:CARD=A,DEV=0',
  hostId: null,
  instanceNum: 3,
  enabled: true,
  outputPath: null,
  outputDev: null,
  notes: '',
  outputMode: 'stereo',
};

test('legacy instance: env file is exactly what it was before physical ports', () => {
  assert.equal(
    buildEnvContent(legacyInstance),
    '# Snapclient instance: Spa 1\nSNAPCLIENT_OPTS="-h 192.168.1.10 -p 1704 -s hw:CARD=A,DEV=0 --hostID 11111111-2222-3333-4444-555555555555 --instance 3"\n',
  );
});

test('legacy instance: unit file keeps its pre-physical-port layout, run as snapaudio', () => {
  assert.equal(
    buildServiceContent(legacyInstance),
    `[Unit]
Description=Snapcast client - Spa 1
After=network-online.target sound.target
Wants=network-online.target

[Service]
Type=simple
User=snapaudio
Group=audio
EnvironmentFile=/etc/snapclient-manager/11111111-2222-3333-4444-555555555555.env
ExecStart=/usr/bin/snapclient $SNAPCLIENT_OPTS
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
`,
  );
});

test('physical instance: env has the port and no -s; keeps --hostID and --instance', () => {
  const env = buildEnvContent({ ...legacyInstance, hostId: 'spa-1', outputPath: PORT_A, outputDev: 0 });
  assert.equal(
    env,
    `# Snapclient instance: Spa 1\nSNAPCLIENT_OPTS="-h 192.168.1.10 -p 1704 --hostID spa-1 --instance 3"\nSNAPCLIENT_OUTPUT_PATH="${PORT_A}"\nSNAPCLIENT_OUTPUT_DEV="0"\n`,
  );
});

test('physical instance: unit runs the launcher with a preserved runtime directory', () => {
  const unit = buildServiceContent({ ...legacyInstance, outputPath: PORT_A, outputDev: 0 });
  assert.match(unit, new RegExp(`^ExecStart=${LAUNCHER_PATH.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm'));
  assert.match(unit, /^RuntimeDirectory=snapclient-manager\/11111111-2222-3333-4444-555555555555$/m);
  assert.match(unit, /^RuntimeDirectoryPreserve=yes$/m);
  assert.match(unit, /^Restart=on-failure$/m);
  assert.match(unit, /^SuccessExitStatus=143$/m);
  assert.match(unit, /^RestartPreventExitStatus=2 3$/m);
  assert.match(unit, /^User=snapaudio$/m);
  assert.match(unit, /^Group=audio$/m);
  assert.doesNotMatch(unit, /\/usr\/bin\/snapclient/);
});

test('instance with undefined output fields is not physical (legacy unit)', () => {
  const unit = buildServiceContent({ ...legacyInstance, outputPath: undefined, outputDev: undefined } as any);
  assert.match(unit, /^ExecStart=\/usr\/bin\/snapclient \$SNAPCLIENT_OPTS$/m);
  assert.doesNotMatch(unit, /SuccessExitStatus|RuntimeDirectory/);
});

function makeService(alsa: FakeAlsa, stateDir = mkdtempSync(path.join(os.tmpdir(), 'state-'))) {
  const alsaConfPath = path.join(mkdtempSync(path.join(os.tmpdir(), 'alsa-conf-')), 'conf.d', '60-snapcast-manager.conf');
  return { service: new SnapclientInstanceService(alsa.root, stateDir, alsaConfPath), stateDir, alsaConfPath };
}

test('createInstance() with a physical port stores the canonical path, DEV and current PCM', async () => {
  const alsa = twoDacs();
  const { service } = makeService(alsa);
  const calls: Call[] = [];
  const restore = stubAllPlatformCalls(calls);
  try {
    const inst = await service.createInstance({
      name: uniqueName('zone'), host: '127.0.0.1', port: 1704,
      outputPath: PORT_A.replace('-usb-', '-usbv2-'), outputDev: 0, confirmedTone: true,
    });
    const row = db.prepare('SELECT * FROM snapclient_instances WHERE id = ?').get(inst.id) as any;
    assert.equal(row.output_path, PORT_A);
    assert.equal(row.output_dev, 0);
    assert.equal(row.soundcard, 'hw:1,0');
    assert.equal(inst.outputPort, 'USB 1.2');
    const env = calls.find(c => c.kind === 'files.installPrivilegedFile' && c.args[0].endsWith('.env'));
    assert.match(env!.args[1], /SNAPCLIENT_OUTPUT_PATH="pci-0000:00:14.0-usb-0:1.2:1.0"/);
    // Tests share one DB: delete what each test creates so ports stay free.
    await service.deleteInstance(inst.id);
  } finally {
    restore();
    alsa.cleanup();
  }
});

test('createInstance() with a physical port is rejected without the tone confirmation', async () => {
  const alsa = twoDacs();
  const { service } = makeService(alsa);
  const calls: Call[] = [];
  const restore = stubAllPlatformCalls(calls);
  try {
    await assert.rejects(
      service.createInstance({ name: uniqueName('zone'), host: '127.0.0.1', port: 1704, outputPath: PORT_A, outputDev: 0 }),
      OutputSelectionError,
    );
    assert.equal(calls.length, 0);
  } finally {
    restore();
    alsa.cleanup();
  }
});

test('createInstance() rejects a port that is not connected or not a playback PCM', async () => {
  const alsa = twoDacs();
  const { service } = makeService(alsa);
  const restore = stubAllPlatformCalls([]);
  try {
    await assert.rejects(
      service.createInstance({ name: uniqueName('zone'), host: '127.0.0.1', port: 1704, outputPath: 'pci-0000:00:14.0-usb-0:9.9:1.0', outputDev: 0, confirmedTone: true }),
      /not connected/,
    );
    await assert.rejects(
      service.createInstance({ name: uniqueName('zone'), host: '127.0.0.1', port: 1704, outputPath: PORT_A, outputDev: 7, confirmedTone: true }),
      /not connected/,
    );
    await assert.rejects(
      service.createInstance({ name: uniqueName('zone'), host: '127.0.0.1', port: 1704, outputPath: '../controlC1', outputDev: 0, confirmedTone: true }),
      OutputSelectionError,
    );
  } finally {
    restore();
    alsa.cleanup();
  }
});

test('createInstance() rejects a port already used by another instance', async () => {
  const alsa = twoDacs();
  const { service } = makeService(alsa);
  const restore = stubAllPlatformCalls([]);
  try {
    const first = await service.createInstance({ name: uniqueName('zone'), host: '127.0.0.1', port: 1704, outputPath: PORT_B, outputDev: 0, confirmedTone: true });
    await assert.rejects(
      service.createInstance({ name: uniqueName('zone'), host: '127.0.0.1', port: 1704, outputPath: PORT_B, outputDev: 0, confirmedTone: true }),
      new RegExp(`already used by ${first.name}`),
    );
    await service.deleteInstance(first.id);
  } finally {
    restore();
    alsa.cleanup();
  }
});

test('two concurrent creates for the same port: one wins, the other is an OutputSelectionError', async () => {
  const alsa = twoDacs();
  const { service } = makeService(alsa);
  const calls: Call[] = [];
  const restore = stubAllPlatformCalls(calls);
  const before = (db.prepare('SELECT COUNT(*) AS n FROM snapclient_instances').get() as any).n;
  let results: PromiseSettledResult<any>[] = [];
  try {
    const mk = () => service.createInstance({ name: uniqueName('zone'), host: '127.0.0.1', port: 1704, outputPath: PORT_B, outputDev: 0, confirmedTone: true });
    results = await Promise.allSettled([mk(), mk()]);
    const ok = results.filter(r => r.status === 'fulfilled') as PromiseFulfilledResult<any>[];
    const bad = results.filter(r => r.status === 'rejected') as PromiseRejectedResult[];
    assert.equal(ok.length, 1);
    assert.equal(bad.length, 1);
    assert.ok(bad[0].reason instanceof OutputSelectionError, String(bad[0].reason));
    assert.match(bad[0].reason.message, /already used/);
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM snapclient_instances').get() as any).n, before + 1);
    // Only the winner wrote files.
    assert.equal(calls.filter(c => c.kind === 'files.installPrivilegedFile' && c.args[0].endsWith('.service')).length, 1);
  } finally {
    for (const r of results) if (r.status === 'fulfilled') await service.deleteInstance(r.value.id);
    restore();
    alsa.cleanup();
  }
});

test('updateInstance() onto a port taken meanwhile maps the unique index error to OutputSelectionError', async () => {
  const alsa = twoDacs();
  const { service } = makeService(alsa);
  const restore = stubAllPlatformCalls([]);
  try {
    const a = await service.createInstance({ name: uniqueName('a'), host: '127.0.0.1', port: 1704, outputPath: PORT_A, outputDev: 0, confirmedTone: true });
    const b = await service.createInstance({ name: uniqueName('b'), host: '127.0.0.1', port: 1704, soundcard: 'hw:CARD=Nope,DEV=0' });
    // Simulate the race: the check passes, then another writer takes the port.
    db.prepare('UPDATE snapclient_instances SET output_path=?, output_dev=0 WHERE id=?').run(PORT_B, a.id);
    const realList = service.listOutputs.bind(service);
    (service as any).listOutputs = async () => (await realList()).map(o => ({ ...o, inUseBy: null }));
    try {
      await assert.rejects(
        service.updateInstance(b.id, { outputPath: PORT_B, outputDev: 0, confirmedTone: true }),
        (e: any) => e instanceof OutputSelectionError && /already used/.test(e.message),
      );
    } finally {
      await service.deleteInstance(a.id);
      await service.deleteInstance(b.id);
    }
  } finally {
    restore();
    alsa.cleanup();
  }
});

test('switching a legacy instance to a port keeps host_id and instance_num', async () => {
  const alsa = twoDacs();
  const { service } = makeService(alsa);
  const calls: Call[] = [];
  const restore = stubAllPlatformCalls(calls);
  try {
    const legacy = await service.createInstance({ name: uniqueName('legacy'), host: '127.0.0.1', port: 1704, soundcard: 'hw:CARD=Zz,DEV=0', hostId: 'living-room' });
    const before = db.prepare('SELECT * FROM snapclient_instances WHERE id = ?').get(legacy.id) as any;

    await assert.rejects(service.updateInstance(legacy.id, { outputPath: PORT_A, outputDev: 0 }), OutputSelectionError);

    const updated = await service.updateInstance(legacy.id, { outputPath: PORT_A, outputDev: 0, confirmedTone: true });
    const after = db.prepare('SELECT * FROM snapclient_instances WHERE id = ?').get(legacy.id) as any;
    assert.equal(after.host_id, 'living-room');
    assert.equal(after.instance_num, before.instance_num);
    assert.equal(after.output_path, PORT_A);
    assert.equal(updated!.hostId, 'living-room');
    assert.equal(updated!.instanceNum, before.instance_num);
    const env = calls.filter(c => c.kind === 'files.installPrivilegedFile' && c.args[0].endsWith('.env')).pop();
    assert.match(env!.args[1], /--hostID living-room --instance \d+"/);
    assert.ok(calls.some(c => c.kind === 'systemd.control' && c.args[1] === 'restart'));
    await service.deleteInstance(legacy.id);
  } finally {
    restore();
    alsa.cleanup();
  }
});

test('editing name/host of a physical instance needs no new confirmation and keeps the port', async () => {
  const alsa = twoDacs();
  const { service } = makeService(alsa);
  const restore = stubAllPlatformCalls([]);
  try {
    const inst = await service.createInstance({ name: uniqueName('zone'), host: '127.0.0.1', port: 1704, outputPath: PORT_A, outputDev: 0, confirmedTone: true });
    const updated = await service.updateInstance(inst.id, { name: 'Renamed', host: '10.0.0.2', outputPath: PORT_A, outputDev: 0 });
    assert.equal(updated!.name, 'Renamed');
    assert.equal(updated!.outputPath, PORT_A);
    // An unplugged DAC must not block editing other fields.
    alsa.unlink(PORT_A).unlink(PORT_A.replace('-usb-', '-usbv2-'));
    const again = await service.updateInstance(inst.id, { name: 'Renamed again' });
    assert.equal(again!.outputPath, PORT_A);
    await service.deleteInstance(inst.id);
  } finally {
    restore();
    alsa.cleanup();
  }
});

test('GET-then-PUT of whole objects: null port fields and soundcard are ignored', async () => {
  const alsa = twoDacs();
  const { service } = makeService(alsa);
  const restore = stubAllPlatformCalls([]);
  let ids: string[] = [];
  try {
    const legacy = await service.createInstance({ name: uniqueName('legacy'), host: '127.0.0.1', port: 1704, soundcard: 'hw:CARD=Nope,DEV=0' });
    const phys = await service.createInstance({ name: uniqueName('phys'), host: '127.0.0.1', port: 1704, outputPath: PORT_A, outputDev: 0, confirmedTone: true });
    ids = [legacy.id, phys.id];
    const l = await service.updateInstance(legacy.id, { ...legacy, outputPath: null, outputDev: null } as any);
    assert.equal(l?.soundcard, 'hw:CARD=Nope,DEV=0');
    assert.equal(l?.outputPath, null);
    const p = await service.updateInstance(phys.id, { ...phys, soundcard: 'hw:CARD=Other,DEV=0' } as any);
    assert.equal(p?.outputPath, PORT_A);
    assert.equal(p?.soundcard, phys.soundcard);
    const p2 = await service.updateInstance(phys.id, { ...phys, outputPath: null, outputDev: null } as any);
    assert.equal(p2?.outputPath, PORT_A);
  } finally {
    for (const id of ids) await service.deleteInstance(id);
    restore();
    alsa.cleanup();
  }
});

test('legacy instance edits keep working without a port', async () => {
  const alsa = twoDacs();
  const { service } = makeService(alsa);
  const restore = stubAllPlatformCalls([]);
  try {
    const legacy = await service.createInstance({ name: uniqueName('legacy'), host: '127.0.0.1', port: 1704, soundcard: 'hw:CARD=A,DEV=0' });
    const updated = await service.updateInstance(legacy.id, { name: 'Still legacy' });
    assert.equal(updated!.outputPath, null);
    assert.equal(updated!.soundcard, 'hw:CARD=A,DEV=0');
    await service.deleteInstance(legacy.id);
  } finally {
    restore();
    alsa.cleanup();
  }
});

test('listOutputs() marks ports used by physical and legacy instances', async () => {
  const alsa = twoDacs();
  const { service } = makeService(alsa);
  const restore = stubAllPlatformCalls([]);
  try {
    const physical = await service.createInstance({ name: uniqueName('phys'), host: '127.0.0.1', port: 1704, outputPath: PORT_A, outputDev: 0, confirmedTone: true });
    const legacy = await service.createInstance({ name: uniqueName('legacy'), host: '127.0.0.1', port: 1704, soundcard: 'hw:CARD=A_1,DEV=0' });
    const outputs = await service.listOutputs();
    assert.deepEqual(outputs.find(o => o.path === PORT_A)!.inUseBy, { id: physical.id, name: physical.name });
    assert.deepEqual(outputs.find(o => o.path === PORT_B)!.inUseBy, { id: legacy.id, name: legacy.name });
    await service.deleteInstance(physical.id);
    await service.deleteInstance(legacy.id);
  } finally {
    restore();
    alsa.cleanup();
  }
});

test('listInstances() hides a last start recorded for a previous port', async () => {
  const alsa = twoDacs();
  const { service, stateDir } = makeService(alsa);
  const restore = stubAllPlatformCalls([]);
  try {
    const inst = await service.createInstance({ name: uniqueName('zone'), host: '127.0.0.1', port: 1704, outputPath: PORT_B, outputDev: 0, confirmedTone: true });
    mkdirSync(path.join(stateDir, inst.id), { recursive: true });
    writeFileSync(path.join(stateDir, inst.id, 'state'), `status=running\npath=${PORT_A}\ndev=0\npcm=hw:1,0\nat=2026-12-02T14:32:00Z\n`);
    assert.equal((await service.listInstances()).find(x => x.id === inst.id)!.lastStart, null);
    // The twin -usbv2- name of the current port is still the same port.
    writeFileSync(path.join(stateDir, inst.id, 'state'), `status=running\npath=${PORT_B.replace('-usb-', '-usbv2-')}\ndev=0\npcm=hw:2,0\nat=2026-12-02T14:32:00Z\n`);
    assert.equal((await service.listInstances()).find(x => x.id === inst.id)!.lastStart?.pcm, 'hw:2,0');
    // Same port, another PCM: also a previous output.
    writeFileSync(path.join(stateDir, inst.id, 'state'), `status=running\npath=${PORT_B}\ndev=1\npcm=hw:2,1\nat=2026-12-02T14:32:00Z\n`);
    assert.equal((await service.listInstances()).find(x => x.id === inst.id)!.lastStart, null);
    await service.deleteInstance(inst.id);
  } finally {
    restore();
    alsa.cleanup();
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('listOutputs() recognises legacy numeric and plughw soundcard names', async () => {
  const forms: Array<[string, string]> = [
    ['hw:2,0', PORT_B],
    ['plughw:2,0', PORT_B],
    ['plughw:CARD=A_1,DEV=0', PORT_B],
    ['hw:A_1,0', PORT_B],
  ];
  for (const [soundcard, port] of forms) {
    const alsa = twoDacs();
    const { service } = makeService(alsa);
    const restore = stubAllPlatformCalls([]);
    let legacyId: string | null = null;
    try {
      const legacy = await service.createInstance({ name: uniqueName('legacy'), host: '127.0.0.1', port: 1704, soundcard });
      legacyId = legacy.id;
      const out = (await service.listOutputs()).find(o => o.path === port)!;
      assert.deepEqual(out.inUseBy, { id: legacy.id, name: legacy.name }, soundcard);
    } finally {
      if (legacyId) await service.deleteInstance(legacyId);
      restore();
      alsa.cleanup();
    }
  }
});

test('listInstances() reports last start, port label and mixer card', async () => {
  const alsa = twoDacs();
  const { service, stateDir } = makeService(alsa);
  const restore = stubAllPlatformCalls([]);
  try {
    const inst = await service.createInstance({ name: uniqueName('zone'), host: '127.0.0.1', port: 1704, outputPath: PORT_B, outputDev: 0, confirmedTone: true });
    mkdirSync(path.join(stateDir, inst.id), { recursive: true });
    writeFileSync(path.join(stateDir, inst.id, 'state'), `status=running\npath=${PORT_B}\ndev=0\npcm=hw:2,0\nat=2026-12-02T14:32:00Z\n`);
    const legacy = await service.createInstance({ name: uniqueName('legacy'), host: '127.0.0.1', port: 1704, soundcard: 'hw:CARD=PCH,DEV=0' });

    const views = await service.listInstances();
    const v = views.find(x => x.id === inst.id)!;
    assert.equal(v.outputPort, 'USB 1.3');
    assert.equal(v.lastStart?.pcm, 'hw:2,0');
    assert.equal(v.mixerCard, '2');
    const l = views.find(x => x.id === legacy.id)!;
    assert.equal(l.outputPort, null);
    assert.equal(l.lastStart, null);
    assert.equal(l.mixerCard, 'PCH');
    await service.deleteInstance(inst.id);
    await service.deleteInstance(legacy.id);
  } finally {
    restore();
    alsa.cleanup();
    rmSync(stateDir, { recursive: true, force: true });
  }
});

// The tone must use the launcher's own resolution, so `sh` runs for real
// against the fake tree; only `aplay` is stubbed.
function stubAplay(calls: Call[], result: { stderr?: string; fail?: boolean; missing?: boolean } = {}): () => void {
  const realRun = execModule.run;
  return stubModuleFn(execModule, 'run', async (bin: string, args: string[], opts: any) => {
    if (bin !== 'aplay') return realRun(bin, args, opts);
    calls.push({ kind: 'exec.run', args: [bin, args, opts] });
    if (result.missing) throw new execModule.ExecError('aplay', args, null, '', '', 'ENOENT');
    if (result.fail) throw new execModule.ExecError('aplay', args, 1, '', result.stderr ?? '');
    return { stdout: '', stderr: '' };
  });
}

test('testOutputTone() plays on the PCM the launcher resolves, with the tone samples', async () => {
  const alsa = twoDacs();
  const { service } = makeService(alsa);
  const calls: Call[] = [];
  const restore = stubAplay(calls);
  try {
    const result = await service.testOutputTone(PORT_B, 0);
    assert.deepEqual(result, { pcm: 'hw:2,0' });
    const [bin, args, opts] = calls[0].args;
    assert.equal(bin, 'aplay');
    assert.deepEqual(args, ['-q', '-t', 'raw', '-D', 'hw:2,0', '-f', 'S16_LE', '-r', '48000', '-c', '2', '-']);
    assert.ok(Buffer.isBuffer(opts.input));
    assert.equal(opts.input.length, 48000 * 2 * 2);
    assert.equal(opts.timeoutMs, 10_000);
  } finally {
    restore();
    alsa.cleanup();
  }
});

test('testOutputTone() follows the port after the card number changes', async () => {
  const alsa = twoDacs();
  const { service } = makeService(alsa);
  const calls: Call[] = [];
  const restore = stubAplay(calls);
  try {
    alsa.removeCard(2).addCard({ number: 0, id: 'A_1', name: APPLE, playback: [{ device: 0, name: 'USB Audio' }] }).link(PORT_B, 0);
    assert.deepEqual(await service.testOutputTone(PORT_B, 0), { pcm: 'hw:0,0' });
  } finally {
    restore();
    alsa.cleanup();
  }
});

test('testOutputTone() names the missing port and never plays elsewhere', async () => {
  const alsa = twoDacs();
  const { service } = makeService(alsa);
  const calls: Call[] = [];
  const restore = stubAplay(calls);
  try {
    await assert.rejects(service.testOutputTone('pci-0000:00:14.0-usb-0:9.9:1.0', 0), (err: any) => {
      assert.ok(err instanceof ToneError);
      assert.match(err.message, /USB 9\.9/);
      assert.match(err.message, /not connected/);
      return true;
    });
    await assert.rejects(service.testOutputTone('../controlC1', 0), ToneError);
    assert.equal(calls.length, 0);
  } finally {
    restore();
    alsa.cleanup();
  }
});

test('busy device: aplay error is shown with a hint', async () => {
  const alsa = twoDacs();
  const { service } = makeService(alsa);
  const restore = stubAplay([], { fail: true, stderr: 'aplay: main:831: audio open error: Device or resource busy' });
  try {
    await assert.rejects(service.testOutputTone(PORT_A, 0), (err: any) => {
      assert.ok(err instanceof ToneError);
      assert.equal(err.pcm, 'hw:1,0');
      assert.match(err.message, /Device or resource busy/);
      assert.match(err.message, /stop the instance/i);
      return true;
    });
  } finally {
    restore();
    alsa.cleanup();
  }
});

test('missing aplay: the tone error says to install alsa-utils', async () => {
  const alsa = twoDacs();
  const { service } = makeService(alsa);
  const restore = stubAplay([], { missing: true });
  try {
    await assert.rejects(service.testOutputTone(PORT_A, 0), (err: any) => {
      assert.ok(err instanceof ToneError);
      assert.match(err.message, /aplay not found/);
      assert.match(err.message, /alsa-utils/);
      return true;
    });
  } finally {
    restore();
    alsa.cleanup();
  }
});

test('testInstanceTone(): physical instance uses the launcher, legacy uses its saved name', async () => {
  const alsa = twoDacs();
  const { service } = makeService(alsa);
  const platform = stubAllPlatformCalls([]);
  let physicalId = '';
  let legacyId = '';
  try {
    physicalId = (await service.createInstance({ name: uniqueName('zone'), host: '127.0.0.1', port: 1704, outputPath: PORT_A, outputDev: 0, confirmedTone: true })).id;
    legacyId = (await service.createInstance({ name: uniqueName('legacy'), host: '127.0.0.1', port: 1704, soundcard: 'hw:CARD=A_1,DEV=0' })).id;
  } finally {
    platform();
  }
  const calls: Call[] = [];
  const restore = stubAplay(calls);
  try {
    assert.deepEqual(await service.testInstanceTone(physicalId), { pcm: 'hw:1,0' });
    assert.deepEqual(await service.testInstanceTone(legacyId), { pcm: 'hw:CARD=A_1,DEV=0' });
    assert.equal(await service.testInstanceTone('no-such-id'), null);
    assert.deepEqual(calls.map(c => c.args[1][4]), ['hw:1,0', 'hw:CARD=A_1,DEV=0']);
  } finally {
    restore();
    const cleanupStubs = stubAllPlatformCalls([]);
    await service.deleteInstance(physicalId);
    await service.deleteInstance(legacyId);
    cleanupStubs();
    alsa.cleanup();
  }
});

test('diagnoseZones(): reports the resolved PCM and the unit state of each instance', async () => {
  const alsa = twoDacs();
  const { service } = makeService(alsa);
  const restore = stubAllPlatformCalls([]);
  let id = '';
  try {
    const inst = await service.createInstance({
      name: uniqueName('diag'), host: '127.0.0.1', port: 1704, outputPath: PORT_A, outputDev: 0, confirmedTone: true,
    });
    id = inst.id;
    const zones = await service.diagnoseZones();
    const z = zones.find(d => d.id === id)!;
    assert.equal(z.pcm, 'hw:1,0');
    assert.equal(z.serviceState, 'inactive');
    assert.equal(z.state, 'stopped');
  } finally {
    if (id) await service.deleteInstance(id);
    restore();
    alsa.cleanup();
  }
});

function legacyClientUnit(instance) {
  return buildServiceContent(instance).replace(/^User=.*\n/m, '').replace(/^Group=.*\n/m, '');
}

function clientUnitPath(id: string) {
  return `/etc/systemd/system/snapclient-manager-${id}.service`;
}

test('migrateUnitsToUnprivileged() regenerates a generated unit that has no User=', async () => {
  const instance = await createTestInstance();
  const calls: Call[] = [];
  const restore = stubAllPlatformCalls(calls);
  const restoreRead = stubModuleFn(filesModule, 'readTextFile', async (p: string) => {
    if (p === clientUnitPath(instance.id)) return legacyClientUnit(instance);
    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  });
  try {
    await snapclientInstanceService.migrateUnitsToUnprivileged();
    const svcCall = calls.find(
      c => c.kind === 'files.installPrivilegedFile' && c.args[0] === clientUnitPath(instance.id),
    );
    assert.match(svcCall!.args[1], /^User=snapaudio$/m);
    const restarts = calls.filter(
      c => c.kind === 'systemd.control' && c.args[0] === `snapclient-manager-${instance.id}.service` && c.args[1] === 'restart',
    );
    assert.equal(restarts.length, instance.enabled ? 1 : 0);
  } finally {
    restoreRead();
    restore();
  }
});

test('migrateUnitsToUnprivileged() leaves a custom ExecStart unchanged', async () => {
  const instance = await createTestInstance();
  const calls: Call[] = [];
  const restore = stubAllPlatformCalls(calls);
  const restoreRead = stubModuleFn(filesModule, 'readTextFile', async (p: string) => {
    if (p === clientUnitPath(instance.id)) {
      return legacyClientUnit(instance).replace(/^ExecStart=.*$/m, 'ExecStart=/opt/custom/run');
    }
    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  });
  try {
    await snapclientInstanceService.migrateUnitsToUnprivileged();
    assert.equal(calls.filter(c => c.kind === 'files.installPrivilegedFile').length, 0);
  } finally {
    restoreRead();
    restore();
  }
});

test('migrateUnitsToUnprivileged() regenerates a physical-port unit and keeps the launcher', async () => {
  const alsa = twoDacs();
  const { service } = makeService(alsa);
  const calls: Call[] = [];
  const restore = stubAllPlatformCalls(calls);
  let id = '';
  try {
    const inst = await service.createInstance({
      name: uniqueName('phys-migrate'), host: '127.0.0.1', port: 1704, outputPath: PORT_A, outputDev: 0, confirmedTone: true,
    });
    id = inst.id;
    const rootUnit = buildServiceContent(inst).replace(/^User=.*\n/m, '').replace(/^Group=.*\n/m, '');
    const restoreRead = stubModuleFn(filesModule, 'readTextFile', async (p: string) => {
      if (p === clientUnitPath(id)) return rootUnit;
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });
    try {
      calls.length = 0;
      await service.migrateUnitsToUnprivileged();
      const svc = calls.find(c => c.kind === 'files.installPrivilegedFile' && c.args[0] === clientUnitPath(id));
      assert.match(svc!.args[1], /^User=snapaudio$/m);
      assert.match(svc!.args[1], new RegExp(`^ExecStart=${LAUNCHER_PATH.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm'));
      const env = calls.find(c => c.kind === 'files.installPrivilegedFile' && c.args[0].endsWith(`${id}.env`));
      assert.match(env!.args[1], /SNAPCLIENT_OUTPUT_PATH="pci-0000:00:14.0-usb-0:1.2:1.0"/);
    } finally {
      restoreRead();
    }
  } finally {
    if (id) await service.deleteInstance(id);
    restore();
    alsa.cleanup();
  }
});

// ============================================================================
// Notes and output modes (mono / balanced).
// ============================================================================

test('env files: mono/balanced add the mode for the launcher, or wrap a legacy name; stereo adds nothing', () => {
  const physical = { ...legacyInstance, outputPath: PORT_A, outputDev: 0 };
  assert.doesNotMatch(buildEnvContent(physical), /OUTPUT_MODE/);
  assert.match(buildEnvContent({ ...physical, outputMode: 'mono' }), /^SNAPCLIENT_OUTPUT_MODE="mono"$/m);
  assert.match(buildEnvContent({ ...physical, outputMode: 'balanced' }), /^SNAPCLIENT_OUTPUT_MODE="balanced"$/m);
  assert.match(
    buildEnvContent({ ...legacyInstance, outputMode: 'balanced' }),
    / -s snapmgr_balanced:CARD=A,DEV=0 /,
  );
  assert.match(buildEnvContent({ ...legacyInstance, soundcard: 'hw:2,0', outputMode: 'mono' }), / -s snapmgr_mono:CARD=2,DEV=0 /);
});

test('ALSA config: mono sums L+R on both channels, balanced inverts the right one', () => {
  assert.match(ALSA_CONF, /pcm\.snapmgr_mono \{[\s\S]*ttable\.0\.1 0\.5\n\t\tttable\.1\.1 0\.5\n/);
  assert.match(ALSA_CONF, /pcm\.snapmgr_balanced \{[\s\S]*ttable\.0\.1 -0\.5\n\t\tttable\.1\.1 -0\.5\n/);
  assert.match(ALSA_CONF, /card \$CARD/);
});

test('createInstance() stores notes and mode, and writes the ALSA config before the unit', async () => {
  const alsa = twoDacs();
  const { service, alsaConfPath } = makeService(alsa);
  const calls: Call[] = [];
  const restore = stubAllPlatformCalls(calls);
  try {
    const inst = await service.createInstance({
      name: uniqueName('zone'), host: '127.0.0.1', port: 1704, outputPath: PORT_A, outputDev: 0, confirmedTone: true,
      notes: 'MZ-140Q input 1, TS cable', outputMode: 'mono',
    });
    assert.equal(inst.notes, 'MZ-140Q input 1, TS cable');
    assert.equal(inst.outputMode, 'mono');
    const row = db.prepare('SELECT notes, output_mode FROM snapclient_instances WHERE id = ?').get(inst.id) as any;
    assert.deepEqual({ ...row }, { notes: 'MZ-140Q input 1, TS cable', output_mode: 'mono' });
    const installs = calls.filter(c => c.kind === 'files.installPrivilegedFile').map(c => c.args[0]);
    assert.equal(installs[0], alsaConfPath);
    assert.ok(installs.some((p: string) => p.endsWith('.env')));
    const conf = calls.find(c => c.kind === 'files.installPrivilegedFile' && c.args[0] === alsaConfPath);
    assert.equal(conf!.args[1], ALSA_CONF);
    await service.deleteInstance(inst.id);
  } finally {
    restore();
    alsa.cleanup();
  }
});

test('a stereo instance never writes the ALSA config', async () => {
  const alsa = twoDacs();
  const { service, alsaConfPath } = makeService(alsa);
  const calls: Call[] = [];
  const restore = stubAllPlatformCalls(calls);
  try {
    const inst = await service.createInstance({ name: uniqueName('zone'), host: '127.0.0.1', port: 1704, outputPath: PORT_A, outputDev: 0, confirmedTone: true });
    assert.equal(inst.outputMode, 'stereo');
    assert.equal(inst.notes, '');
    assert.ok(!calls.some(c => c.kind === 'files.installPrivilegedFile' && c.args[0] === alsaConfPath));
    await service.deleteInstance(inst.id);
  } finally {
    restore();
    alsa.cleanup();
  }
});

test('updateInstance(): a notes-only change is saved without rewriting files or restarting', async () => {
  const alsa = twoDacs();
  const { service } = makeService(alsa);
  const restore = stubAllPlatformCalls([]);
  let id = '';
  try {
    id = (await service.createInstance({ name: uniqueName('zone'), host: '127.0.0.1', port: 1704, outputPath: PORT_A, outputDev: 0, confirmedTone: true })).id;
  } finally {
    restore();
  }
  const calls: Call[] = [];
  const restore2 = stubAllPlatformCalls(calls);
  try {
    const updated = await service.updateInstance(id, { notes: 'Input 5, RCA' });
    assert.equal(updated!.notes, 'Input 5, RCA');
    assert.ok(!calls.some(c => c.kind === 'files.installPrivilegedFile'));
    assert.ok(!calls.some(c => c.kind === 'systemd.control'));

    const moded = await service.updateInstance(id, { outputMode: 'balanced' });
    assert.equal(moded!.outputMode, 'balanced');
    assert.equal(moded!.notes, 'Input 5, RCA');
    assert.ok(calls.some(c => c.kind === 'systemd.control' && c.args[1] === 'restart'));
    await service.deleteInstance(id);
  } finally {
    restore2();
    alsa.cleanup();
  }
});

test('updateInstance() rejects an unknown mode, long notes, and mono on a legacy name that is not a card', async () => {
  const alsa = twoDacs();
  const { service } = makeService(alsa);
  const restore = stubAllPlatformCalls([]);
  const ids: string[] = [];
  try {
    const phys = await service.createInstance({ name: uniqueName('zone'), host: '127.0.0.1', port: 1704, outputPath: PORT_A, outputDev: 0, confirmedTone: true });
    const legacy = await service.createInstance({ name: uniqueName('legacy'), host: '127.0.0.1', port: 1704, soundcard: 'default' });
    ids.push(phys.id, legacy.id);
    await assert.rejects(service.updateInstance(phys.id, { outputMode: 'surround' } as any), OutputSelectionError);
    await assert.rejects(service.updateInstance(phys.id, { notes: 'x'.repeat(501) }), OutputSelectionError);
    await assert.rejects(service.updateInstance(phys.id, { notes: 42 } as any), OutputSelectionError);
    await assert.rejects(service.updateInstance(legacy.id, { outputMode: 'mono' }), /hw:CARD=A,DEV=0/);
    assert.equal((await service.updateInstance(phys.id, { notes: 'x'.repeat(500) }))!.notes.length, 500);
  } finally {
    for (const id of ids) await service.deleteInstance(id);
    restore();
    alsa.cleanup();
  }
});

test('tone in mono/balanced plays through snapmgr_<mode> on the resolved card and writes the ALSA config', async () => {
  const alsa = twoDacs();
  const { service, alsaConfPath } = makeService(alsa);
  const calls: Call[] = [];
  const restoreAplay = stubAplay(calls);
  const restoreSudo = stubModuleFn(execModule, 'needsSudo', () => false);
  try {
    assert.deepEqual(await service.testOutputTone(PORT_B, 0, 'balanced'), { pcm: 'snapmgr_balanced:CARD=2,DEV=0' });
    assert.equal(calls[0].args[1][4], 'snapmgr_balanced:CARD=2,DEV=0');
    assert.equal(readFileSync(alsaConfPath, 'utf8'), ALSA_CONF);
    assert.deepEqual(await service.testOutputTone(PORT_A, 0), { pcm: 'hw:1,0' });
    await assert.rejects(service.testOutputTone(PORT_A, 0, 'surround' as any), ToneError);
  } finally {
    restoreSudo();
    restoreAplay();
    alsa.cleanup();
  }
});

test('testInstanceTone() uses the instance mode', async () => {
  const alsa = twoDacs();
  const { service } = makeService(alsa);
  const platform = stubAllPlatformCalls([]);
  let id = '';
  try {
    id = (await service.createInstance({ name: uniqueName('zone'), host: '127.0.0.1', port: 1704, outputPath: PORT_A, outputDev: 0, confirmedTone: true, outputMode: 'mono' })).id;
  } finally {
    platform();
  }
  const calls: Call[] = [];
  const restoreAplay = stubAplay(calls);
  const restoreSudo = stubModuleFn(execModule, 'needsSudo', () => false);
  try {
    assert.deepEqual(await service.testInstanceTone(id), { pcm: 'snapmgr_mono:CARD=1,DEV=0' });
  } finally {
    restoreSudo();
    restoreAplay();
    const cleanupStubs = stubAllPlatformCalls([]);
    await service.deleteInstance(id);
    cleanupStubs();
    alsa.cleanup();
  }
});

test('installAlsaConfigIfUsed() writes the config only when an instance needs it', async () => {
  const alsa = twoDacs();
  const { service, alsaConfPath } = makeService(alsa);
  const calls: Call[] = [];
  const restore = stubAllPlatformCalls(calls);
  try {
    db.prepare("UPDATE snapclient_instances SET output_mode = 'stereo'").run();
    await service.installAlsaConfigIfUsed();
    assert.ok(!calls.some(c => c.kind === 'files.installPrivilegedFile'));
    const inst = await snapclientInstanceService.createInstance({ name: uniqueName('legacy'), host: '127.0.0.1', port: 1704, soundcard: 'hw:CARD=A,DEV=0', outputMode: 'balanced' });
    calls.length = 0;
    await service.installAlsaConfigIfUsed();
    assert.deepEqual(calls.filter(c => c.kind === 'files.installPrivilegedFile').map(c => c.args[0]), [alsaConfPath]);
    await snapclientInstanceService.deleteInstance(inst.id);
  } finally {
    restore();
    alsa.cleanup();
  }
});

// ---- DSP routing (services/dsp.ts / dsp/route.ts) ----

const routedInstance = {
  id: 'abc',
  name: 'Kitchen',
  host: '127.0.0.1',
  port: 1704,
  soundcard: 'hw:CARD=DAC,DEV=0',
  hostId: null,
  instanceNum: 2,
  enabled: true,
  outputPath: null,
  outputDev: null,
  notes: '',
  outputMode: 'stereo' as const,
};

test('buildEnvContent without DSP plays straight to the card', () => {
  assert.equal(
    buildEnvContent(routedInstance),
    '# Snapclient instance: Kitchen\nSNAPCLIENT_OPTS="-h 127.0.0.1 -p 1704 -s hw:CARD=DAC,DEV=0 --hostID abc --instance 2"\n',
  );
});

test('buildEnvContent with DSP plays into the loopback substream at the DSP rate with latency', () => {
  assert.equal(
    buildEnvContent(routedInstance, { subdevice: 3, samplerate: 48000, latencyMs: 43 }),
    '# Snapclient instance: Kitchen\nSNAPCLIENT_OPTS="-h 127.0.0.1 -p 1704 -s hw:CARD=Loopback,DEV=1,SUBDEV=3 --hostID abc --instance 2 --sampleformat 48000:32:* --latency 43"\n',
  );
});

test('applyRouting rewrites the env file from the stored DSP route and restarts the instance', async () => {
  const calls: Call[] = [];
  const written: Record<string, string> = {};
  const restore = stubAllPlatformCalls(calls);
  const restoreFiles = stubModuleFn(filesModule, 'installPrivilegedFile', async (dest: string, content: string) => {
    written[dest] = content;
  });
  try {
    const inst = await snapclientInstanceService.createInstance({ name: 'Routed', host: '127.0.0.1', port: 1704, soundcard: 'hw:CARD=X,DEV=0' });
    db.prepare('INSERT INTO dsp_settings (instance_id, enabled, subdevice, settings) VALUES (?, 1, 5, ?)').run(
      inst.id,
      JSON.stringify({ samplerate: 96000, chunksize: 2048 }),
    );
    calls.length = 0;
    assert.equal(await snapclientInstanceService.applyRouting(inst.id), true);
    assert.match(written[`/etc/snapclient-manager/${inst.id}.env`], /-s hw:CARD=Loopback,DEV=1,SUBDEV=5 .*--sampleformat 96000:32:\* --latency 43"/);
    assert.ok(calls.some(c => c.kind === 'systemd.control' && c.args[0] === `snapclient-manager-${inst.id}.service` && c.args[1] === 'restart'));
    assert.equal(await snapclientInstanceService.applyRouting('nope'), false);
  } finally {
    restoreFiles();
    restore();
  }
});

test('host ID and host must be a single argument: "Pool -> General" is rejected and nothing is saved', async () => {
  const alsa = twoDacs();
  const { service } = makeService(alsa);
  const calls: Call[] = [];
  const restore = stubAllPlatformCalls(calls);
  try {
    const base = { name: uniqueName('host-id'), host: '127.0.0.1', port: 1704, soundcard: 'hw:CARD=Zz,DEV=0' };
    const created = await service.createInstance({ ...base, hostId: ' pool-general ', notes: 'Pool -> General' });
    assert.equal(created.hostId, 'pool-general');
    const stored = service.getInstance(created.id)!;
    assert.doesNotMatch(buildEnvContent(stored), /->/, 'notes never reach the command line');

    for (const bad of ['Pool -> General', 'Pool General', '-x', 'a"b', 'a\nb', "a'b", 'a\\b', 'a$b']) {
      await assert.rejects(service.createInstance({ ...base, name: uniqueName('bad'), hostId: bad }), /Host ID/, bad);
      await assert.rejects(service.updateInstance(created.id, { hostId: bad }), /Host ID/, bad);
      await assert.rejects(service.updateInstance(created.id, { host: bad }), /Snapserver host/, bad);
    }
    assert.deepEqual(service.getInstance(created.id), stored);

    const cleared = await service.updateInstance(created.id, { hostId: '' });
    assert.equal(cleared!.hostId, null);
    await service.deleteInstance(created.id);
  } finally {
    restore();
    alsa.cleanup();
  }
});
