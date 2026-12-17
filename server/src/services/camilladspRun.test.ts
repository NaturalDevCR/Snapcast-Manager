// Runs the DSP unit's start chain for a physical-port instance:
// server/scripts/snapclient-launch.sh with server/scripts/camilladsp-run.sh
// as its SNAPCLIENT_BIN, against a FakeAlsa tree and a fake camilladsp that
// records its argv and the config it was given.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, chmodSync, rmSync } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { FakeAlsa } from '../test-support/fakeAlsa';

const LAUNCHER = path.join(__dirname, '../../scripts/snapclient-launch.sh');
const RUNNER = path.join(__dirname, '../../scripts/camilladsp-run.sh');
const USB = 'pci-0000:00:14.0-usb-0:1.2:1.0';
const DAC = { id: 'A', name: 'USB Audio DAC', playback: [{ device: 0, name: 'USB Audio' }] };

interface Sandbox { alsa: FakeAlsa; dir: string; runDir: string; template: string; argsFile: string; seenConfig: string; fakeBin: string }

function sandbox(): Sandbox {
  const alsa = new FakeAlsa();
  const dir = mkdtempSync(path.join(os.tmpdir(), 'camilla-run-test-'));
  const runDir = path.join(dir, 'run');
  mkdirSync(runDir);
  const template = path.join(dir, 'zone.yml');
  writeFileSync(template, '{"devices":{"playback":{"type":"Alsa","device":"@OUTPUT_PCM@"}}}\n');
  const argsFile = path.join(dir, 'args');
  const seenConfig = path.join(dir, 'seen-config');
  const fakeBin = path.join(dir, 'camilladsp');
  // Records argv and the config (last argument), then runs until killed.
  writeFileSync(
    fakeBin,
    `#!/bin/sh\ntrap 'exit 0' TERM\necho "$@" > "${argsFile}"\nfor last; do :; done\ncat "$last" > "${seenConfig}"\nwhile :; do sleep 0.1; done\n`,
  );
  chmodSync(fakeBin, 0o755);
  return { alsa, dir, runDir, template, argsFile, seenConfig, fakeBin };
}

function cleanup(s: Sandbox) {
  s.alsa.cleanup();
  rmSync(s.dir, { recursive: true, force: true });
}

function start(s: Sandbox, extra: Record<string, string> = {}) {
  const child = spawn('sh', [LAUNCHER], {
    env: {
      PATH: process.env.PATH,
      SNAPCLIENT_LAUNCH_ROOT: s.alsa.root,
      SNAPCLIENT_LAUNCH_WAIT: '0',
      SNAPCLIENT_LAUNCH_POLL: '0.2',
      SNAPCLIENT_OUTPUT_PATH: USB,
      SNAPCLIENT_OUTPUT_DEV: '0',
      SNAPCLIENT_OPTS: '',
      SNAPCLIENT_BIN: RUNNER,
      CAMILLA_BIN: s.fakeBin,
      CAMILLA_TEMPLATE: s.template,
      CAMILLA_OPTS: '-p 18740 -a 127.0.0.1 -s /var/lib/snapcast-dsp/z.yml -l warn',
      RUNTIME_DIRECTORY: s.runDir,
      ...extra,
    },
  });
  let stderr = '';
  child.stderr.on('data', d => (stderr += d));
  const done = new Promise<{ code: number | null; stderr: string }>(resolve => child.on('close', code => resolve({ code, stderr })));
  return { child, done };
}

async function waitFor(check: () => boolean, ms = 3000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise(r => setTimeout(r, 50));
  }
}

test('CamillaDSP starts on the PCM the port resolves to, from a filled-in copy of the config', async () => {
  const s = sandbox();
  try {
    s.alsa.addCard({ number: 3, ...DAC }).link(USB, 3);
    const run = start(s);
    await waitFor(() => existsSync(s.seenConfig) && readFileSync(s.seenConfig, 'utf8').length > 0);
    const copy = path.join(s.runDir, 'config.yml');
    assert.equal(readFileSync(s.argsFile, 'utf8').trim(), `-p 18740 -a 127.0.0.1 -s /var/lib/snapcast-dsp/z.yml -l warn ${copy}`);
    assert.match(readFileSync(s.seenConfig, 'utf8'), /"device":"hw:3,0"/);
    assert.match(readFileSync(s.template, 'utf8'), /@OUTPUT_PCM@/, 'the stored config keeps the placeholder');
    assert.match(readFileSync(path.join(s.runDir, 'state'), 'utf8'), /^status=running$/m);
    run.child.kill('SIGTERM');
    assert.equal((await run.done).code, 143);
  } finally {
    cleanup(s);
  }
});

test('missing DAC: CamillaDSP never starts on another card', async () => {
  const s = sandbox();
  try {
    s.alsa.addCard({ number: 0, ...DAC }).link('pci-0000:00:14.0-usb-0:1.3:1.0', 0);
    const r = await start(s).done;
    assert.equal(r.code, 5);
    assert.equal(existsSync(s.argsFile), false);
  } finally {
    cleanup(s);
  }
});

test('port moves while running: CamillaDSP is stopped so systemd restarts it on the new card', async () => {
  const s = sandbox();
  try {
    s.alsa.addCard({ number: 1, ...DAC }).link(USB, 1);
    const run = start(s);
    await waitFor(() => existsSync(s.argsFile));
    s.alsa.removeCard(1).addCard({ number: 2, ...DAC }).link(USB, 2);
    const r = await run.done;
    assert.equal(r.code, 6);
  } finally {
    cleanup(s);
  }
});

test('camilladsp-run.sh refuses anything but hw:<card>,<dev> or a mode device on numbers', async () => {
  const s = sandbox();
  try {
    const bad = [[], ['-s'], ['-s', 'default'], ['-s', 'hw:1,0;rm'], ['-s', 'hw:1/0,0'], ['-x', 'hw:1,0'],
      ['-s', 'snapmgr_mono:CARD=A,DEV=0'], ['-s', 'snapmgr_other:CARD=1,DEV=0'], ['-s', 'snapmgr_mono:CARD=1,DEV=0/x']];
    for (const args of bad) {
      const child = spawn('sh', [RUNNER, ...args], {
        env: { PATH: process.env.PATH, CAMILLA_BIN: s.fakeBin, CAMILLA_TEMPLATE: s.template, RUNTIME_DIRECTORY: s.runDir },
      });
      const code = await new Promise(resolve => child.on('close', resolve));
      assert.equal(code, 1, `args ${JSON.stringify(args)}`);
    }
    assert.equal(existsSync(s.argsFile), false);
  } finally {
    cleanup(s);
  }
});

test('output mode: CamillaDSP plays through the mode device on the resolved card', async () => {
  const s = sandbox();
  try {
    s.alsa.addCard({ number: 4, ...DAC }).link(USB, 4);
    const run = start(s, { SNAPCLIENT_OUTPUT_MODE: 'balanced' });
    await waitFor(() => existsSync(s.seenConfig) && readFileSync(s.seenConfig, 'utf8').length > 0);
    assert.match(readFileSync(s.seenConfig, 'utf8'), /"device":"snapmgr_balanced:CARD=4,DEV=0"/);
    run.child.kill('SIGTERM');
    await run.done;
  } finally {
    cleanup(s);
  }
});
