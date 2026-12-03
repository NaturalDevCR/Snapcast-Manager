// Runs server/scripts/snapclient-launch.sh with `sh` (dash on the Ubuntu
// CI runner, like Debian hosts) against a FakeAlsa tree and a fake
// snapclient that records its argv and waits to be killed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'child_process';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, chmodSync, rmSync } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { FakeAlsa } from '../test-support/fakeAlsa';

const LAUNCHER = path.join(__dirname, '../../scripts/snapclient-launch.sh');
const USB = 'pci-0000:00:14.0-usb-0:1.2:1.0';
const USBV2 = 'pci-0000:00:14.0-usbv2-0:1.2:1.0';
const APPLE = { id: 'A', name: 'USB-C to 3.5mm Headphone Jack Adapter', playback: [{ device: 0, name: 'USB Audio' }] };

interface Sandbox { alsa: FakeAlsa; dir: string; argsFile: string; killedFile: string; fakeBin: string; stateDir: string }

function sandbox(): Sandbox {
  const alsa = new FakeAlsa();
  const dir = mkdtempSync(path.join(os.tmpdir(), 'launch-test-'));
  const argsFile = path.join(dir, 'args');
  const killedFile = path.join(dir, 'killed');
  const fakeBin = path.join(dir, 'snapclient');
  writeFileSync(
    fakeBin,
    `#!/bin/sh\ntrap 'echo killed > "${killedFile}"; exit 0' TERM\necho "$@" > "${argsFile}"\nwhile :; do sleep 0.1; done\n`,
  );
  chmodSync(fakeBin, 0o755);
  return { alsa, dir, argsFile, killedFile, fakeBin, stateDir: dir };
}

function cleanup(s: Sandbox) {
  s.alsa.cleanup();
  rmSync(s.dir, { recursive: true, force: true });
}

function env(s: Sandbox, extra: Record<string, string>): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    SNAPCLIENT_LAUNCH_ROOT: s.alsa.root,
    SNAPCLIENT_BIN: s.fakeBin,
    SNAPCLIENT_LAUNCH_WAIT: '0',
    SNAPCLIENT_LAUNCH_POLL: '0.2',
    SNAPCLIENT_OPTS: '-h 127.0.0.1 -p 1704 --hostID zone1 --instance 1',
    RUNTIME_DIRECTORY: s.stateDir,
    ...extra,
  };
}

function start(s: Sandbox, extra: Record<string, string>, args: string[] = []) {
  const child = spawn('sh', [LAUNCHER, ...args], { env: env(s, extra) });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', d => (stdout += d));
  child.stderr.on('data', d => (stderr += d));
  const done = new Promise<{ code: number | null; stdout: string; stderr: string }>(resolve =>
    child.on('close', code => resolve({ code, stdout, stderr })),
  );
  return { child, done };
}

async function waitFor(check: () => boolean, ms = 3000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise(r => setTimeout(r, 50));
  }
}

function state(s: Sandbox): Record<string, string> {
  const text = readFileSync(path.join(s.stateDir, 'state'), 'utf8');
  return Object.fromEntries(text.trim().split('\n').map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
}

test('--resolve follows the same port from controlC0 to controlC2', async () => {
  const s = sandbox();
  try {
    s.alsa.addCard({ number: 0, ...APPLE }).link(USB, 0);
    const first = await start(s, { SNAPCLIENT_OUTPUT_PATH: USB, SNAPCLIENT_OUTPUT_DEV: '0' }, ['--resolve']).done;
    assert.equal(first.code, 0, first.stderr);
    assert.equal(first.stdout.trim(), 'hw:0,0');

    s.alsa.removeCard(0).addCard({ number: 2, ...APPLE }).link(USB, 2);
    const second = await start(s, { SNAPCLIENT_OUTPUT_PATH: USB, SNAPCLIENT_OUTPUT_DEV: '0' }, ['--resolve']).done;
    assert.equal(second.code, 0, second.stderr);
    assert.equal(second.stdout.trim(), 'hw:2,0');
  } finally {
    cleanup(s);
  }
});

test('--resolve never writes the state file', async () => {
  const s = sandbox();
  try {
    s.alsa.addCard({ number: 1, ...APPLE }).link(USB, 1);
    await start(s, { SNAPCLIENT_OUTPUT_PATH: USB, SNAPCLIENT_OUTPUT_DEV: '0' }, ['--resolve']).done;
    assert.equal(existsSync(path.join(s.stateDir, 'state')), false);
  } finally {
    cleanup(s);
  }
});

test('missing DAC: exit 5, snapclient never runs, state says missing', async () => {
  const s = sandbox();
  try {
    s.alsa.addCard({ number: 0, ...APPLE }).link('pci-0000:00:14.0-usb-0:1.3:1.0', 0);
    const r = await start(s, { SNAPCLIENT_OUTPUT_PATH: USB, SNAPCLIENT_OUTPUT_DEV: '0' }).done;
    assert.equal(r.code, 5);
    assert.match(r.stderr, /not connected/);
    assert.equal(existsSync(s.argsFile), false, 'snapclient must not start on another card');
    assert.equal(state(s).status, 'missing');
    assert.equal(state(s).path, USB);
  } finally {
    cleanup(s);
  }
});

test('DAC that appears during the wait is picked up', async () => {
  const s = sandbox();
  try {
    const run = start(s, { SNAPCLIENT_OUTPUT_PATH: USB, SNAPCLIENT_OUTPUT_DEV: '0', SNAPCLIENT_LAUNCH_WAIT: '5' });
    await new Promise(r => setTimeout(r, 300));
    s.alsa.addCard({ number: 3, ...APPLE }).link(USB, 3);
    await waitFor(() => existsSync(s.argsFile));
    assert.match(readFileSync(s.argsFile, 'utf8'), /-s hw:3,0/);
    assert.equal(state(s).status, 'running');
    assert.equal(state(s).pcm, 'hw:3,0');
    run.child.kill('SIGTERM');
    const r = await run.done;
    assert.equal(r.code, 143);
  } finally {
    cleanup(s);
  }
});

test('SNAPCLIENT_OPTS is split on spaces but never glob-expanded', async () => {
  const s = sandbox();
  try {
    s.alsa.addCard({ number: 4, ...APPLE }).link(USB, 4);
    // A file in the launcher's cwd that `a[0-9]` would match.
    writeFileSync(path.join(s.dir, 'a1'), '');
    const child = spawn('sh', [LAUNCHER], {
      cwd: s.dir,
      env: env(s, { SNAPCLIENT_OUTPUT_PATH: USB, SNAPCLIENT_OUTPUT_DEV: '0', SNAPCLIENT_OPTS: '-h 127.0.0.1 --hostID a[0-9] --instance 1' }),
    });
    await waitFor(() => existsSync(s.argsFile));
    const args = readFileSync(s.argsFile, 'utf8');
    assert.match(args, /--hostID a\[0-9\] --instance 1/);
    assert.doesNotMatch(args, /--hostID a1/);
    child.kill('SIGTERM');
    await new Promise(r => child.on('close', r));
  } finally {
    cleanup(s);
  }
});

test('passes SNAPCLIENT_OPTS through and adds -s with the resolved PCM', async () => {
  const s = sandbox();
  try {
    s.alsa.addCard({ number: 4, ...APPLE }).link(USB, 4);
    const run = start(s, { SNAPCLIENT_OUTPUT_PATH: USB, SNAPCLIENT_OUTPUT_DEV: '0' });
    await waitFor(() => existsSync(s.argsFile));
    assert.equal(readFileSync(s.argsFile, 'utf8').trim(), '-h 127.0.0.1 -p 1704 --hostID zone1 --instance 1 -s hw:4,0');
    run.child.kill('SIGTERM');
    await run.done;
  } finally {
    cleanup(s);
  }
});

test('mono and balanced modes play through snapmgr_<mode> on the resolved card; state keeps hw:N,D', async () => {
  for (const mode of ['mono', 'balanced']) {
    const s = sandbox();
    try {
      s.alsa.addCard({ number: 4, ...APPLE }).link(USB, 4);
      const run = start(s, { SNAPCLIENT_OUTPUT_PATH: USB, SNAPCLIENT_OUTPUT_DEV: '0', SNAPCLIENT_OUTPUT_MODE: mode });
      await waitFor(() => existsSync(s.argsFile));
      assert.equal(
        readFileSync(s.argsFile, 'utf8').trim(),
        `-h 127.0.0.1 -p 1704 --hostID zone1 --instance 1 -s snapmgr_${mode}:CARD=4,DEV=0`,
      );
      assert.equal(state(s).pcm, 'hw:4,0');
      run.child.kill('SIGTERM');
      await run.done;
    } finally {
      cleanup(s);
    }
  }
});

test('stereo mode is the same as no mode; an unknown mode exits 2 before snapclient runs', async () => {
  const s = sandbox();
  try {
    s.alsa.addCard({ number: 4, ...APPLE }).link(USB, 4);
    const run = start(s, { SNAPCLIENT_OUTPUT_PATH: USB, SNAPCLIENT_OUTPUT_DEV: '0', SNAPCLIENT_OUTPUT_MODE: 'stereo' });
    await waitFor(() => existsSync(s.argsFile));
    assert.match(readFileSync(s.argsFile, 'utf8'), / -s hw:4,0$/m);
    run.child.kill('SIGTERM');
    await run.done;
    rmSync(s.argsFile);

    const bad = await start(s, { SNAPCLIENT_OUTPUT_PATH: USB, SNAPCLIENT_OUTPUT_DEV: '0', SNAPCLIENT_OUTPUT_MODE: 'surround; rm -rf /' }).done;
    assert.equal(bad.code, 2);
    assert.match(bad.stderr, /invalid output mode/);
    assert.equal(existsSync(s.argsFile), false);
  } finally {
    cleanup(s);
  }
});

test('capture-only PCM: exit 4, state not-playback', async () => {
  const s = sandbox();
  try {
    s.alsa.addCard({ number: 1, id: 'Mic', name: 'USB Mic', capture: [0] }).link(USB, 1);
    const r = await start(s, { SNAPCLIENT_OUTPUT_PATH: USB, SNAPCLIENT_OUTPUT_DEV: '0' }).done;
    assert.equal(r.code, 4);
    assert.equal(state(s).status, 'not-playback');
    assert.equal(existsSync(s.argsFile), false);
  } finally {
    cleanup(s);
  }
});

test('only the usbv2 twin exists: still resolves', async () => {
  const s = sandbox();
  try {
    s.alsa.addCard({ number: 2, ...APPLE }).link(USBV2, 2);
    const r = await start(s, { SNAPCLIENT_OUTPUT_PATH: USB, SNAPCLIENT_OUTPUT_DEV: '0' }, ['--resolve']).done;
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout.trim(), 'hw:2,0');
  } finally {
    cleanup(s);
  }
});

test('invalid inputs: exit 2', async () => {
  const s = sandbox();
  try {
    for (const [p, d] of [['../x', '0'], ['a/b', '0'], [USB, 'x'], ['', '0'], [USB, '']]) {
      const r = await start(s, { SNAPCLIENT_OUTPUT_PATH: p, SNAPCLIENT_OUTPUT_DEV: d }, ['--resolve']).done;
      assert.equal(r.code, 2, `path=${p} dev=${d}`);
    }
  } finally {
    cleanup(s);
  }
});

test('link that is not a controlC device: exit 3', async () => {
  const s = sandbox();
  try {
    const { symlinkSync } = await import('fs');
    symlinkSync('../pcmC0D0p', path.join(s.alsa.root, 'dev/snd/by-path', USB));
    const r = await start(s, { SNAPCLIENT_OUTPUT_PATH: USB, SNAPCLIENT_OUTPUT_DEV: '0' }, ['--resolve']).done;
    assert.equal(r.code, 3);
  } finally {
    cleanup(s);
  }
});

test('port moves while running: snapclient stopped, exit 6, state lost', async () => {
  const s = sandbox();
  try {
    s.alsa.addCard({ number: 2, ...APPLE }).addCard({ number: 3, ...APPLE, id: 'A_1' }).link(USB, 2);
    const run = start(s, { SNAPCLIENT_OUTPUT_PATH: USB, SNAPCLIENT_OUTPUT_DEV: '0' });
    await waitFor(() => existsSync(s.argsFile));
    s.alsa.link(USB, 3);
    const r = await run.done;
    assert.equal(r.code, 6);
    assert.equal(state(s).status, 'lost');
    assert.equal(existsSync(s.killedFile), true, 'snapclient must be killed');
  } finally {
    cleanup(s);
  }
});

test('port unplugged while running: snapclient stopped, exit 6', async () => {
  const s = sandbox();
  try {
    s.alsa.addCard({ number: 2, ...APPLE }).link(USB, 2);
    const run = start(s, { SNAPCLIENT_OUTPUT_PATH: USB, SNAPCLIENT_OUTPUT_DEV: '0' });
    await waitFor(() => existsSync(s.argsFile));
    s.alsa.unlink(USB).removeCard(2);
    const r = await run.done;
    assert.equal(r.code, 6);
    assert.equal(existsSync(s.killedFile), true);
  } finally {
    cleanup(s);
  }
});

test('snapclient exit codes that systemd reads as "do not restart" or "clean stop" become 1', async () => {
  // RestartPreventExitStatus=2 3 and SuccessExitStatus=143 are meant for the
  // launcher's own codes, so snapclient's own 2, 3 or 143 must not reach systemd.
  for (const [code, expected] of [[2, 1], [3, 1], [143, 1], [7, 7], [0, 0]] as const) {
    const s = sandbox();
    try {
      writeFileSync(s.fakeBin, `#!/bin/sh\nexit ${code}\n`);
      s.alsa.addCard({ number: 1, ...APPLE }).link(USB, 1);
      const r = await start(s, { SNAPCLIENT_OUTPUT_PATH: USB, SNAPCLIENT_OUTPUT_DEV: '0' }).done;
      assert.equal(r.code, expected, `snapclient exit ${code}`);
      assert.equal(state(s).status, 'exited');
    } finally {
      cleanup(s);
    }
  }
});
