// eslint-disable-next-line @typescript-eslint/ban-ts-comment -- see snapclientInstances.test.ts's header
// @ts-nocheck
//
// Same isolation and stubbing pattern as snapclientInstances.test.ts:
// DB_PATH points at a temp file before the database module loads, and
// platform functions are replaced on their module objects per test.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'path';
import * as os from 'os';
import * as fs from 'fs';
import { createHash } from 'crypto';

const tmpDbPath = path.join(os.tmpdir(), `camilladsp-test-${process.pid}-${Date.now()}.db`);
process.env.DB_PATH = tmpDbPath;
process.env.NODE_ENV = 'test';

import {
  CamillaDspService,
  camillaAssetName,
  selectV4Release,
  parseCamillaVersion,
  firstErrorLine,
} from './camilladsp';
import * as execModule from '../platform/exec';
import * as filesModule from '../platform/files';
import db from '../database';

function stub(mod: any, key: string, impl: any): () => void {
  const original = mod[key];
  mod[key] = impl;
  return () => {
    mod[key] = original;
  };
}

function tempPaths() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camilla-paths-'));
  fs.mkdirSync(path.join(root, 'modprobe.d'));
  fs.mkdirSync(path.join(root, 'bin'));
  return {
    root,
    paths: {
      binary: path.join(root, 'bin', 'camilladsp'),
      procCards: path.join(root, 'cards'),
      modulesLoadFile: path.join(root, 'modules-load.conf'),
      modprobeDir: path.join(root, 'modprobe.d'),
      modprobeFile: path.join(root, 'modprobe.d', 'snapcast-manager-aloop.conf'),
    },
  };
}

const releasesJson = (digest: string | null) => [
  { tag_name: 'v5.0.0', draft: false, prerelease: false, assets: [] },
  { tag_name: 'v4.2.0-beta1', draft: false, prerelease: true, assets: [] },
  {
    tag_name: 'v4.1.3',
    draft: false,
    prerelease: false,
    assets: ['amd64', 'aarch64', 'armv7', 'armv6'].map(a => ({
      name: `camilladsp-linux-${a}.tar.gz`,
      browser_download_url: `https://example.invalid/${a}.tar.gz`,
      digest,
    })),
  },
  { tag_name: 'v4.0.1', draft: false, prerelease: false, assets: [] },
  { tag_name: 'v3.0.1', draft: false, prerelease: false, assets: [] },
];

test('asset names per architecture', () => {
  assert.equal(camillaAssetName('x64'), 'camilladsp-linux-amd64.tar.gz');
  assert.equal(camillaAssetName('arm64'), 'camilladsp-linux-aarch64.tar.gz');
  assert.equal(camillaAssetName('arm', '7'), 'camilladsp-linux-armv7.tar.gz');
  assert.equal(camillaAssetName('arm', 6), 'camilladsp-linux-armv6.tar.gz');
  assert.equal(camillaAssetName('ia32'), null);
});

test('selectV4Release picks the newest stable 4.x release', () => {
  const r = selectV4Release(releasesJson(null));
  assert.equal(r.tag, 'v4.1.3');
  assert.equal(r.version, '4.1.3');
  assert.equal(r.assets.length, 4);
  assert.equal(selectV4Release([{ tag_name: 'v3.0.0', assets: [] }]), null);
  assert.equal(selectV4Release({ message: 'rate limited' }), null);
});

test('parseCamillaVersion and firstErrorLine', () => {
  assert.equal(parseCamillaVersion('CamillaDSP 4.1.3\n'), '4.1.3');
  assert.equal(parseCamillaVersion('nothing'), null);
  assert.equal(
    firstErrorLine('', 'Starting\nConfig error: Invalid filter parameter freq\n'),
    'Config error: Invalid filter parameter freq',
  );
});

test('status: not installed, loopback absent', async () => {
  const { paths } = tempPaths();
  const restore = stub(globalThis, 'fetch', async () => ({ ok: true, json: async () => releasesJson(null) }));
  try {
    const s = await new CamillaDspService(paths).getStatus();
    assert.equal(s.installed, false);
    assert.equal(s.version, null);
    assert.equal(s.latestVersion, '4.1.3');
    assert.equal(s.updateAvailable, false);
    assert.equal(s.loopbackLoaded, false);
    assert.equal(s.loopbackConfigured, false);
    assert.equal(s.enabledCount, 0);
    assert.equal(s.maxInstances, 8);
  } finally {
    restore();
  }
});

test('status: installed older version, loopback loaded, GitHub unreachable', async () => {
  const { paths } = tempPaths();
  fs.writeFileSync(paths.binary, '#!/bin/sh\n', { mode: 0o755 });
  fs.writeFileSync(paths.procCards, ' 0 [Headphones     ]: bcm2835 - x\n 1 [Loopback       ]: Loopback - Loopback\n');
  fs.writeFileSync(paths.modulesLoadFile, 'snd-aloop\n');
  const restores = [
    stub(globalThis, 'fetch', async () => {
      throw new Error('offline');
    }),
    stub(execModule, 'run', async (bin: string) => {
      assert.equal(bin, paths.binary);
      return { stdout: 'CamillaDSP 4.0.1\n', stderr: '' };
    }),
  ];
  try {
    const s = await new CamillaDspService(paths).getStatus();
    assert.equal(s.installed, true);
    assert.equal(s.version, '4.0.1');
    assert.equal(s.latestVersion, null);
    assert.equal(s.loopbackLoaded, true);
    assert.equal(s.loopbackConfigured, true);
  } finally {
    restores.forEach(r => r());
  }
});

/** Stubs a full install run; `archiveBytes` is what wget "downloads". */
function stubInstall(paths, archiveBytes: Buffer, opts: { modprobeLoads?: boolean } = {}) {
  const calls: string[][] = [];
  const written: Record<string, string> = {};
  const restores = [
    stub(execModule, 'needsSudo', () => true),
    stub(execModule, 'run', async (bin: string, args: string[]) => {
      calls.push([bin, ...args]);
      if (bin === 'wget') fs.writeFileSync(args[1], archiveBytes);
      if (bin === 'tar') {
        const dir = args[args.indexOf('-C') + 1];
        fs.mkdirSync(path.join(dir, 'sub'));
        fs.writeFileSync(path.join(dir, 'sub', 'camilladsp'), 'binary');
      }
      if (bin === 'sudo' && args[0] === 'cp') fs.copyFileSync(args[1], args[2]);
      if (bin === 'sudo' && args[0] === 'chmod') fs.chmodSync(args[2], 0o755);
      if (bin === 'sudo' && args[0] === 'modprobe' && opts.modprobeLoads) {
        fs.writeFileSync(paths.procCards, ' 2 [Loopback       ]: Loopback - Loopback\n');
      }
      if (bin === 'sudo' && args[0] === 'modprobe' && !opts.modprobeLoads) {
        throw new execModule.ExecError('sudo', args, 1, '', 'not allowed');
      }
      if (bin === paths.binary) return { stdout: 'CamillaDSP 4.1.3\n', stderr: '' };
      return { stdout: '', stderr: '' };
    }),
    stub(filesModule, 'installPrivilegedFile', async (dest: string, content: string) => {
      written[dest] = content;
      fs.writeFileSync(dest, content);
    }),
  ];
  return { calls, written, restore: () => restores.forEach(r => r()) };
}

test('install downloads, verifies, installs, and loads the loopback', async () => {
  const { paths } = tempPaths();
  const bytes = Buffer.from('fake archive');
  const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
  const restoreFetch = stub(globalThis, 'fetch', async () => ({ ok: true, json: async () => releasesJson(digest) }));
  const s = stubInstall(paths, bytes, { modprobeLoads: true });
  let afterInstallRan = false;
  try {
    const msg = await new CamillaDspService(paths).install({ afterInstall: async () => void (afterInstallRan = true) });
    assert.match(msg, /CamillaDSP 4\.1\.3 installed/);
    assert.match(msg, /loopback loaded/i);
    const bins = s.calls.map(c => c.slice(0, 2).join(' '));
    assert.ok(bins.includes('wget -qO'));
    assert.ok(bins.some(b => b.startsWith('tar -xzf')));
    assert.ok(s.calls.some(c => c[0] === 'sudo' && c[1] === 'cp' && c[3] === paths.binary));
    assert.ok(s.calls.some(c => c.join(' ') === `sudo chmod 755 ${paths.binary}`));
    assert.ok(s.calls.some(c => c.join(' ') === 'sudo modprobe snd-aloop'));
    assert.match(s.written[paths.modulesLoadFile], /^snd-aloop$/m);
    assert.match(s.written[paths.modprobeFile], /options snd-aloop pcm_substreams=8/);
    assert.equal(afterInstallRan, true);
  } finally {
    s.restore();
    restoreFetch();
  }
});

test('install aborts on a checksum mismatch before touching the system', async () => {
  const { paths } = tempPaths();
  const restoreFetch = stub(globalThis, 'fetch', async () => ({
    ok: true,
    json: async () => releasesJson(`sha256:${'0'.repeat(64)}`),
  }));
  const s = stubInstall(paths, Buffer.from('tampered'));
  try {
    await assert.rejects(new CamillaDspService(paths).install(), /SHA-256/);
    assert.ok(!s.calls.some(c => c[0] === 'sudo'));
  } finally {
    s.restore();
    restoreFetch();
  }
});

test('install keeps going when modprobe is refused and says a reboot will load it', async () => {
  const { paths } = tempPaths();
  const restoreFetch = stub(globalThis, 'fetch', async () => ({ ok: true, json: async () => releasesJson(null) }));
  const s = stubInstall(paths, Buffer.from('x'), { modprobeLoads: false });
  try {
    const msg = await new CamillaDspService(paths).install();
    assert.match(msg, /reboot/);
  } finally {
    s.restore();
    restoreFetch();
  }
});

test('setupLoopback leaves existing snd-aloop options alone', async () => {
  const { paths } = tempPaths();
  fs.writeFileSync(path.join(paths.modprobeDir, 'alsa-base.conf'), 'options snd_aloop index=5 pcm_substreams=4\n');
  fs.writeFileSync(paths.procCards, ' 5 [Loopback       ]: Loopback - Loopback\n');
  const s = stubInstall(paths, Buffer.from('x'));
  try {
    assert.match(await new CamillaDspService(paths).setupLoopback(), /loaded/);
    assert.equal(s.written[paths.modprobeFile], undefined);
    assert.ok(!s.calls.some(c => c[1] === 'modprobe'));
  } finally {
    s.restore();
  }
});

test('uninstall is refused while a zone uses DSP, and removes files otherwise', async () => {
  const { paths } = tempPaths();
  const s = stubInstall(paths, Buffer.from('x'));
  try {
    db.prepare("INSERT INTO dsp_settings (instance_id, enabled, subdevice, settings) VALUES ('z', 1, 0, '{}')").run();
    await assert.rejects(new CamillaDspService(paths).uninstall(), /Turn off DSP/);
    db.prepare("DELETE FROM dsp_settings WHERE instance_id = 'z'").run();
    await new CamillaDspService(paths).uninstall();
    assert.ok(
      s.calls.some(c => c.join(' ') === `sudo rm -f ${paths.binary} ${paths.modulesLoadFile} ${paths.modprobeFile}`),
    );
  } finally {
    s.restore();
  }
});

test('checkConfig maps a CamillaDSP failure to its first error line', async () => {
  const { paths } = tempPaths();
  const seen: string[] = [];
  const restore = stub(execModule, 'run', async (bin: string, args: string[]) => {
    seen.push(fs.readFileSync(args[1], 'utf-8'));
    if (seen.length === 2) throw new execModule.ExecError(bin, args, 101, '', 'Invalid config file!\nunknown field `foo`');
    return { stdout: 'Config is valid', stderr: '' };
  });
  try {
    const service = new CamillaDspService(paths);
    assert.deepEqual(await service.checkConfig('a: 1'), { ok: true });
    assert.deepEqual(await service.checkConfig('foo: 1'), { ok: false, error: 'Invalid config file! unknown field `foo`' });
    assert.deepEqual(seen, ['a: 1', 'foo: 1']);
  } finally {
    restore();
  }
});
