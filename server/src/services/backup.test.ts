// eslint-disable-next-line @typescript-eslint/ban-ts-comment -- deliberate, see explanation below
// @ts-nocheck
//
// Why: see server/src/platform/systemd.test.ts's identical header for the
// full investigation into the `node --test --import ts-node/register`
// parameter-type-stripping bug this pragma works around. This file's
// `stubModuleFn` helper binds parameterized functions to module-exports
// properties (execModule.run/needsSudo, and fs/promises's
// access/readdir/stat), which hits the same bug. Correctness is
// independently confirmed with real type-checking via:
//   npx tsc --noEmit --strict --target es2020 --module commonjs \
//     --esModuleInterop --skipLibCheck src/services/backup.test.ts
// This does not affect `npm run build` (test files are excluded from
// tsconfig's project) or the production `services/backup.ts` file, which
// has no such pragma.
//
// TASK 10 -- migrates services/backup.ts off child_process.exec() string
// interpolation onto platform/exec.ts's argv-based run(). These tests must
// be RED against the pre-migration code (private methods/behavior below
// don't exist in that shape yet -- e.g. resolveExistingSources() built its
// glob results via a shell `ls` call, not fs.readdir()) and GREEN once the
// migration lands.
//
// `fs/promises` mocking note: `backup.ts` does `import fs from 'fs/promises'`
// (a DEFAULT import of a Node builtin). A namespace (`import * as`) import
// of a builtin gets wrapped by TS's `__importStar` into a fresh object with
// non-writable getter bindings, so reassigning `fsPromises.readdir = mock`
// would throw. This file therefore also uses a DEFAULT import of
// `fs/promises` (`fsPromisesDefault` below) -- which for a non-`__esModule`
// module unwraps to `{ default: <the real, mutable, process-wide fs/promises
// module object> }` -- the exact same live object `backup.ts`'s own import
// reads from at call time. Mirrors `services/pipeSources.test.ts`'s
// identical `fsPromises` default-import mocking pattern.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as execModule from '../platform/exec';
import { ExecError } from '../platform/exec';
import { BackupService, BackupComponent, resolveBackupPath } from './backup';
import fsPromisesDefault from 'fs/promises';
import { dbDir } from '../database';
import { WATCHDOGS_CONFIG_DIR } from './watchdog';
import { MPD_CONF_PATHS } from './pipeSources';

const SYSTEMD_DIR = '/etc/systemd/system';
const BACKUP_DIR = '/var/backups/snapmanager';
const MYMPD_CONFIG_DIR = '/var/lib/mympd/config';
const SHAIRPORT_SYNC_CONF = '/etc/shairport-sync.conf';

// Task 60: cross-cutting sources every component's backup must include,
// regardless of `component` -- the manager's own SQLite database directory
// and its /etc/snapcast-manager config. See collectSources()'s docstring.
const CROSS_CUTTING_SOURCES = [dbDir, WATCHDOGS_CONFIG_DIR];

function stubModuleFn(mod: any, key: string, impl: (...args: any[]) => any): () => void {
  const original = mod[key];
  mod[key] = impl;
  return () => {
    mod[key] = original;
  };
}

type Call = { bin: string; args: string[] };

function stubRun(calls: Call[]): () => void {
  return stubModuleFn(execModule, 'run', async (bin: string, args: string[]) => {
    calls.push({ bin, args });
    return { stdout: '', stderr: '' };
  });
}

function stubNeedsSudo(value: boolean): () => void {
  return stubModuleFn(execModule, 'needsSudo', () => value);
}

// ---- resolveExistingSources(): the shell-glob -> fs.readdir replacement ----
//
// Per the Task 10 brief, this uses a REAL temp directory with REAL files
// (fs.mkdtemp) rather than a purely mocked array -- the most convincing
// proof this exact kind of glob-replacement logic isn't subtly wrong. Since
// production hardcodes the literal directory `/etc/systemd/system` (which a
// test process cannot write into), `fs.readdir` itself is stubbed to point
// at the temp directory instead of mocking the directory *listing* --
// `fs.readdirSync(tmpDir)` below is real filesystem I/O against real files.

function mkTmpSystemdDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'snapmanager-test-systemd-'));
  fs.writeFileSync(path.join(dir, 'snapclient-manager-foo.service'), '');
  fs.writeFileSync(path.join(dir, 'snapclient-manager-bar.service'), '');
  fs.writeFileSync(path.join(dir, 'snapcast-radio-my-station.service'), '');
  fs.writeFileSync(path.join(dir, 'snapserver.service'), '');
  fs.writeFileSync(path.join(dir, 'not-a-service-file.txt'), '');
  return dir;
}

// Task 60: resolveExistingSources() now takes an explicit list of dynamic
// unit-name patterns to scan for (previously hardcoded to always scan for
// snapclient-manager-*.service, regardless of which component's backup was
// being built -- exactly the kind of "same files regardless of component"
// bug Task 59's review Finding 1 flagged for the FIXED sources; the dynamic
// scan had the identical problem). collectSources() now decides which
// pattern(s) apply per component.
const SNAPCLIENT_MANAGER_PATTERN = /^snapclient-manager-.*\.service$/;
const SNAPCAST_RADIO_PATTERN = /^snapcast-radio-.*\.service$/;

test('resolveExistingSources() lists a real directory and returns only files matching the given dynamic patterns, mapped to /etc/systemd/system full paths', async () => {
  const tmpDir = mkTmpSystemdDir();
  const restoreReaddir = stubModuleFn(fsPromisesDefault, 'readdir', async (dir: string) => {
    assert.equal(dir, SYSTEMD_DIR);
    return fs.readdirSync(tmpDir); // real fs I/O against the real temp directory
  });
  const restoreAccess = stubModuleFn(fsPromisesDefault, 'access', async () => {
    throw new Error('ENOENT'); // none of the fixed sources exist in this test
  });
  try {
    const service = new BackupService();
    const result = await (service as any).resolveExistingSources(
      ['/etc/snapserver.conf'],
      [SNAPCLIENT_MANAGER_PATTERN],
    );
    assert.deepEqual(
      [...result].sort(),
      [
        `${SYSTEMD_DIR}/snapclient-manager-bar.service`,
        `${SYSTEMD_DIR}/snapclient-manager-foo.service`,
      ].sort(),
    );
  } finally {
    restoreReaddir();
    restoreAccess();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('resolveExistingSources() matches multiple independent dynamic patterns in a single scan', async () => {
  const tmpDir = mkTmpSystemdDir();
  const restoreReaddir = stubModuleFn(fsPromisesDefault, 'readdir', async (dir: string) => {
    assert.equal(dir, SYSTEMD_DIR);
    return fs.readdirSync(tmpDir);
  });
  const restoreAccess = stubModuleFn(fsPromisesDefault, 'access', async () => {
    throw new Error('ENOENT');
  });
  try {
    const service = new BackupService();
    const result = await (service as any).resolveExistingSources(
      [],
      [SNAPCLIENT_MANAGER_PATTERN, SNAPCAST_RADIO_PATTERN],
    );
    assert.deepEqual(
      [...result].sort(),
      [
        `${SYSTEMD_DIR}/snapclient-manager-bar.service`,
        `${SYSTEMD_DIR}/snapclient-manager-foo.service`,
        `${SYSTEMD_DIR}/snapcast-radio-my-station.service`,
      ].sort(),
    );
  } finally {
    restoreReaddir();
    restoreAccess();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('resolveExistingSources() performs NO systemd directory scan at all when given zero dynamic patterns', async () => {
  const restoreReaddir = stubModuleFn(fsPromisesDefault, 'readdir', async (dir: string) => {
    throw new Error(`unexpected readdir(${dir}) -- should not scan when no dynamic patterns given`);
  });
  const restoreAccess = stubModuleFn(fsPromisesDefault, 'access', async (p: string) => {
    if (p === '/etc/snapserver.conf') return;
    throw new Error('ENOENT');
  });
  try {
    const service = new BackupService();
    const result = await (service as any).resolveExistingSources(['/etc/snapserver.conf'], []);
    assert.deepEqual(result, ['/etc/snapserver.conf']);
  } finally {
    restoreReaddir();
    restoreAccess();
  }
});

test('resolveExistingSources() treats a missing/unreadable systemd directory as "found nothing" (matches the original `ls ... || true` swallow)', async () => {
  const restoreReaddir = stubModuleFn(fsPromisesDefault, 'readdir', async (dir: string) => {
    if (dir === SYSTEMD_DIR) {
      const err: any = new Error('ENOENT: no such file or directory');
      err.code = 'ENOENT';
      throw err;
    }
    throw new Error(`unexpected readdir(${dir})`);
  });
  const restoreAccess = stubModuleFn(fsPromisesDefault, 'access', async (p: string) => {
    if (p === '/etc/snapserver.conf') return; // this one "exists"
    throw new Error('ENOENT');
  });
  try {
    const service = new BackupService();
    const result = await (service as any).resolveExistingSources(
      ['/etc/snapserver.conf', '/etc/snapclient-manager'],
      [SNAPCLIENT_MANAGER_PATTERN],
    );
    // The fixed source that does exist is still included; the glob part
    // contributes nothing when the directory can't be listed, but does not
    // throw or drop the sources already found.
    assert.deepEqual(result, ['/etc/snapserver.conf']);
  } finally {
    restoreReaddir();
    restoreAccess();
  }
});

// ---- collectSources(): genuine component-awareness (Task 60) ----
//
// Task 59's review (Finding 1) caught that collectSources() built its
// `sources` array the SAME way regardless of `component` -- every backup
// only ever contained /etc/snapserver.conf* and /etc/snapclient-manager,
// so a pre-install backup for mpd/shairport-sync/mympd never contained
// anything relevant to those packages. This proves each BackupComponent
// now gets genuinely different, relevant sources -- cross-cutting sources
// in every one of them, component-specific sources ONLY in their own
// component (and in 'general', the deliberately-broad fallback).

const ALL_COMPONENTS: BackupComponent[] = [
  'snapserver', 'snapclient', 'snap-ctrl', 'shairport-sync', 'mpd', 'mympd', 'ffmpeg', 'node', 'general',
];

test('collectSources() includes the cross-cutting sources (manager data dir, /etc/snapcast-manager) in EVERY component', () => {
  const service = new BackupService();
  for (const component of ALL_COMPONENTS) {
    const { sources } = (service as any).collectSources(component);
    assert.ok(sources.includes(dbDir), `expected ${component}'s sources to include the manager data dir (${dbDir}), got: ${JSON.stringify(sources)}`);
    assert.ok(sources.includes(WATCHDOGS_CONFIG_DIR), `expected ${component}'s sources to include ${WATCHDOGS_CONFIG_DIR}, got: ${JSON.stringify(sources)}`);
  }
});

test('collectSources() includes the cross-cutting snapcast-radio-*.service dynamic pattern in EVERY component', () => {
  const service = new BackupService();
  for (const component of ALL_COMPONENTS) {
    const { dynamicUnitPatterns } = (service as any).collectSources(component);
    assert.ok(
      dynamicUnitPatterns.some((p: RegExp) => p.source === SNAPCAST_RADIO_PATTERN.source),
      `expected ${component}'s dynamicUnitPatterns to include the snapcast-radio-*.service pattern, got: ${JSON.stringify(dynamicUnitPatterns.map((p: RegExp) => p.source))}`,
    );
  }
});

test('collectSources() includes /var/lib/snapserver for every component, not just snapserver', async () => {
  const service = new BackupService();
  const nonSnapserverComponents: BackupComponent[] = ['mpd', 'mympd', 'shairport-sync', 'snapclient', 'snap-ctrl', 'ffmpeg', 'node'];
  for (const component of nonSnapserverComponents) {
    const { sources } = (service as any).collectSources(component);
    assert.ok(
      sources.includes('/var/lib/snapserver'),
      `component '${component}' must include /var/lib/snapserver (snapserver state) in its backup sources`,
    );
  }
});

test("collectSources('snapserver') includes snapserver.conf/.base/.d/.bak and /var/lib/snapserver, and excludes every other component's sources", () => {
  const service = new BackupService();
  const { sources, dynamicUnitPatterns } = (service as any).collectSources('snapserver');
  for (const p of [
    '/etc/snapserver.conf', '/etc/snapserver.conf.base', '/etc/snapserver.conf.d',
    '/etc/snapserver.conf.bak', '/var/lib/snapserver',
  ]) {
    assert.ok(sources.includes(p), `expected snapserver sources to include ${p}, got: ${JSON.stringify(sources)}`);
  }
  for (const p of ['/etc/snapclient-manager', '/etc/default/snapclient', ...MPD_CONF_PATHS, MYMPD_CONFIG_DIR, SHAIRPORT_SYNC_CONF, '/usr/share/snapserver/snap-ctrl']) {
    assert.ok(!sources.includes(p), `snapserver sources must NOT include ${p} (not snapserver-specific), got: ${JSON.stringify(sources)}`);
  }
  assert.ok(!dynamicUnitPatterns.some((p: RegExp) => p.source === SNAPCLIENT_MANAGER_PATTERN.source));
});

test("collectSources('snapclient') includes /etc/snapclient-manager, /etc/default/snapclient, and the snapclient-manager-*.service dynamic pattern -- excludes snapserver/mpd/mympd/shairport-sync sources, but DOES include /var/lib/snapserver (cross-cutting state)", () => {
  const service = new BackupService();
  const { sources, dynamicUnitPatterns } = (service as any).collectSources('snapclient');
  assert.ok(sources.includes('/etc/snapclient-manager'));
  assert.ok(sources.includes('/etc/default/snapclient'));
  assert.ok(sources.includes('/var/lib/snapserver'), 'snapclient must include /var/lib/snapserver (cross-cutting snapserver state)');
  assert.ok(dynamicUnitPatterns.some((p: RegExp) => p.source === SNAPCLIENT_MANAGER_PATTERN.source));
  for (const p of ['/etc/snapserver.conf', ...MPD_CONF_PATHS, MYMPD_CONFIG_DIR, SHAIRPORT_SYNC_CONF]) {
    assert.ok(!sources.includes(p), `snapclient sources must NOT include ${p}, got: ${JSON.stringify(sources)}`);
  }
});

test("collectSources('mpd') includes MPD_CONF_PATHS and excludes shairport-sync/mympd/snapserver/snapclient sources", () => {
  const service = new BackupService();
  const { sources } = (service as any).collectSources('mpd');
  for (const p of MPD_CONF_PATHS) {
    assert.ok(sources.includes(p), `expected mpd sources to include ${p}, got: ${JSON.stringify(sources)}`);
  }
  for (const p of ['/etc/snapserver.conf', '/etc/snapclient-manager', MYMPD_CONFIG_DIR, SHAIRPORT_SYNC_CONF]) {
    assert.ok(!sources.includes(p), `mpd sources must NOT include ${p}, got: ${JSON.stringify(sources)}`);
  }
});

test("collectSources('mympd') includes /var/lib/mympd/config and excludes mpd/shairport-sync/snapserver/snapclient sources", () => {
  const service = new BackupService();
  const { sources } = (service as any).collectSources('mympd');
  assert.ok(sources.includes(MYMPD_CONFIG_DIR), `expected mympd sources to include ${MYMPD_CONFIG_DIR}, got: ${JSON.stringify(sources)}`);
  for (const p of ['/etc/snapserver.conf', '/etc/snapclient-manager', ...MPD_CONF_PATHS, SHAIRPORT_SYNC_CONF]) {
    assert.ok(!sources.includes(p), `mympd sources must NOT include ${p}, got: ${JSON.stringify(sources)}`);
  }
});

test("collectSources('shairport-sync') includes /etc/shairport-sync.conf and excludes mpd/mympd/snapserver/snapclient sources", () => {
  const service = new BackupService();
  const { sources } = (service as any).collectSources('shairport-sync');
  assert.ok(sources.includes(SHAIRPORT_SYNC_CONF), `expected shairport-sync sources to include ${SHAIRPORT_SYNC_CONF}, got: ${JSON.stringify(sources)}`);
  for (const p of ['/etc/snapserver.conf', '/etc/snapclient-manager', ...MPD_CONF_PATHS, MYMPD_CONFIG_DIR]) {
    assert.ok(!sources.includes(p), `shairport-sync sources must NOT include ${p}, got: ${JSON.stringify(sources)}`);
  }
});

test("collectSources('ffmpeg') and collectSources('node') get ONLY the cross-cutting sources (including /var/lib/snapserver for state) -- neither ships an app-managed config file this service can identify", () => {
  const service = new BackupService();
  for (const component of ['ffmpeg', 'node'] as BackupComponent[]) {
    const { sources, dynamicUnitPatterns } = (service as any).collectSources(component);
    assert.deepEqual([...sources].sort(), [dbDir, WATCHDOGS_CONFIG_DIR, '/var/lib/snapserver'].sort());
    assert.equal(dynamicUnitPatterns.length, 1); // just the cross-cutting radio pattern
  }
});

test("collectSources('general') is the union of every other component's sources (broadest fallback for an unmapped/unknown package)", () => {
  const service = new BackupService();
  const { sources: generalSources, dynamicUnitPatterns: generalPatterns } = (service as any).collectSources('general');
  const expectedSources = new Set<string>([
    dbDir, WATCHDOGS_CONFIG_DIR,
    '/etc/snapserver.conf', '/etc/snapserver.conf.base', '/etc/snapserver.conf.d', '/etc/snapserver.conf.bak', '/var/lib/snapserver',
    '/etc/snapclient-manager', '/etc/default/snapclient',
    '/usr/share/snapserver/snap-ctrl',
    ...MPD_CONF_PATHS,
    MYMPD_CONFIG_DIR,
    SHAIRPORT_SYNC_CONF,
  ]);
  assert.deepEqual(new Set(generalSources), expectedSources);
  assert.ok(generalPatterns.some((p: RegExp) => p.source === SNAPCLIENT_MANAGER_PATTERN.source));
  assert.ok(generalPatterns.some((p: RegExp) => p.source === SNAPCAST_RADIO_PATTERN.source));
});

// ---- createPreUpdateBackup(): tar argv correctness ----
//
// Proves the old manual-quoting bug class (`a.includes(' ') ? \`'${a}'\` :
// a`) is now structurally impossible: an argv array element containing a
// space is just an array element, passed to execFile as-is, no quoting
// needed or possible to get wrong.

function stubCreatePreUpdateBackupFs(opts: {
  existingFixedSources: string[];
  systemdEntries: string[];
  backupDirEntries?: string[];
}): () => void {
  const restores = [
    stubModuleFn(fsPromisesDefault, 'access', async (p: string) => {
      if (opts.existingFixedSources.includes(p)) return;
      throw new Error('ENOENT');
    }),
    stubModuleFn(fsPromisesDefault, 'readdir', async (dir: string) => {
      if (dir === SYSTEMD_DIR) return opts.systemdEntries;
      if (dir === BACKUP_DIR) return opts.backupDirEntries ?? [];
      throw new Error(`unexpected readdir(${dir})`);
    }),
    stubModuleFn(fsPromisesDefault, 'stat', async () => ({ size: 4096 })),
  ];
  return () => restores.forEach(r => r());
}

test('createPreUpdateBackup() invokes tar with each source as a SEPARATE argv element, including one containing a space', async () => {
  const calls: Call[] = [];
  const restoreRun = stubRun(calls);
  const restoreSudo = stubNeedsSudo(false);
  const restoreFs = stubCreatePreUpdateBackupFs({
    existingFixedSources: [dbDir, WATCHDOGS_CONFIG_DIR, '/etc/snapclient-manager'],
    systemdEntries: ['snapclient-manager-my station.service', 'snapserver.service'],
  });
  try {
    const service = new BackupService();
    const result = await service.createPreUpdateBackup('snapclient');

    const tarCalls = calls.filter(c => c.bin === 'tar');
    assert.equal(tarCalls.length, 1);
    const tarArgs = tarCalls[0].args;

    assert.equal(tarArgs[0], 'czf');
    assert.match(tarArgs[1], /^\/var\/backups\/snapmanager\/pre-snapclient-\d{8}-\d{6}\.tar\.gz$/);
    assert.equal(tarArgs[2], '--absolute-names');
    // Sources appear as separate argv elements, unmodified (no quoting, no
    // joining) -- including the one with a space in it. The cross-cutting
    // sources (dbDir, WATCHDOGS_CONFIG_DIR) come first, then snapclient's
    // own fixed source, then the dynamically-discovered unit file --
    // /etc/snapserver.conf is genuinely absent (Task 60: no longer
    // component-blind).
    assert.deepEqual(tarArgs.slice(3), [
      dbDir,
      WATCHDOGS_CONFIG_DIR,
      '/etc/snapclient-manager',
      `${SYSTEMD_DIR}/snapclient-manager-my station.service`,
    ]);

    assert.deepEqual(result.files, [
      dbDir,
      WATCHDOGS_CONFIG_DIR,
      '/etc/snapclient-manager',
      `${SYSTEMD_DIR}/snapclient-manager-my station.service`,
    ]);
  } finally {
    restoreRun();
    restoreSudo();
    restoreFs();
  }
});

test('createPreUpdateBackup() sudo-gates BOTH the tar and chmod calls via argv when needsSudo() is true', async () => {
  const calls: Call[] = [];
  const restoreRun = stubRun(calls);
  const restoreSudo = stubNeedsSudo(true);
  const restoreFs = stubCreatePreUpdateBackupFs({
    existingFixedSources: [WATCHDOGS_CONFIG_DIR],
    systemdEntries: [],
  });
  try {
    const service = new BackupService();
    await service.createPreUpdateBackup('snapclient');

    const tarCalls = calls.filter(c => c.args[0] === 'tar');
    const chmodCalls = calls.filter(c => c.args[0] === 'chmod');
    assert.equal(tarCalls.length, 1);
    assert.equal(chmodCalls.length, 1);
    assert.equal(tarCalls[0].bin, 'sudo');
    assert.equal(chmodCalls[0].bin, 'sudo');
    assert.deepEqual(chmodCalls[0].args.slice(0, 2), ['chmod', '600']);
  } finally {
    restoreRun();
    restoreSudo();
    restoreFs();
  }
});

test("createPreUpdateBackup() chowns the archive back to this process's own uid:gid after chmod 600, so a later unprivileged read (the download route) doesn't hit EACCES on a root:root file", async () => {
  const calls: Call[] = [];
  const restoreRun = stubRun(calls);
  const restoreSudo = stubNeedsSudo(true);
  const restoreFs = stubCreatePreUpdateBackupFs({
    existingFixedSources: [WATCHDOGS_CONFIG_DIR],
    systemdEntries: [],
  });
  try {
    const service = new BackupService();
    const result = await service.createPreUpdateBackup('snapclient');

    const chownCalls = calls.filter(c => c.args[0] === 'chown');
    assert.equal(chownCalls.length, 1);
    assert.equal(chownCalls[0].bin, 'sudo', 'chown must be sudo-gated too, same as tar/chmod, when needsSudo() is true');
    assert.deepEqual(chownCalls[0].args, ['chown', `${process.getuid!()}:${process.getgid!()}`, result.path]);

    // Ordering matters: chown must come AFTER chmod 600 (chowning before
    // it would be pointless -- chmod doesn't touch ownership either way,
    // but this asserts the intended sequence rather than assuming it).
    const chmodIndex = calls.findIndex(c => c.args[0] === 'chmod');
    const chownIndex = calls.findIndex(c => c.args[0] === 'chown');
    assert.ok(chmodIndex < chownIndex, 'chmod must run before chown');
  } finally {
    restoreRun();
    restoreSudo();
    restoreFs();
  }
});

test('createPreUpdateBackup() does NOT sudo-gate tar/chmod when needsSudo() is false', async () => {
  const calls: Call[] = [];
  const restoreRun = stubRun(calls);
  const restoreSudo = stubNeedsSudo(false);
  const restoreFs = stubCreatePreUpdateBackupFs({
    existingFixedSources: [WATCHDOGS_CONFIG_DIR],
    systemdEntries: [],
  });
  try {
    const service = new BackupService();
    await service.createPreUpdateBackup('snapclient');

    assert.equal(calls.some(c => c.bin === 'sudo'), false);
    assert.equal(calls.some(c => c.bin === 'tar'), true);
    assert.equal(calls.some(c => c.bin === 'chmod'), true);
  } finally {
    restoreRun();
    restoreSudo();
    restoreFs();
  }
});

// ---- createPreUpdateBackup(): end-to-end proof that mpd/mympd/shairport-sync
// now get REAL, package-relevant backup coverage (Task 60's whole purpose --
// closes the loop Task 59's review Finding 1 opened: a rollback for these 3
// packages can now genuinely restore something relevant to them). ----

test("createPreUpdateBackup('mpd') genuinely includes /etc/mpd.conf in the tar archive when it exists on disk", async () => {
  const calls: Call[] = [];
  const restoreRun = stubRun(calls);
  const restoreSudo = stubNeedsSudo(false);
  const restoreFs = stubCreatePreUpdateBackupFs({
    existingFixedSources: [WATCHDOGS_CONFIG_DIR, '/etc/mpd.conf'],
    systemdEntries: [],
  });
  try {
    const service = new BackupService();
    const result = await service.createPreUpdateBackup('mpd');
    assert.ok(result.files.includes('/etc/mpd.conf'), `expected mpd's backup files to include /etc/mpd.conf, got: ${JSON.stringify(result.files)}`);
    assert.ok(!result.files.includes('/var/lib/mpd/mpd.conf'), 'the fallback path should not appear when the primary one already exists');
    assert.ok(!result.files.some(f => f.includes('shairport-sync') || f.includes('mympd') || f.includes('snapserver.conf') || f.includes('snapclient-manager')));
  } finally {
    restoreRun();
    restoreSudo();
    restoreFs();
  }
});

test("createPreUpdateBackup('mpd') falls back to /var/lib/mpd/mpd.conf when the primary /etc/mpd.conf does not exist", async () => {
  const calls: Call[] = [];
  const restoreRun = stubRun(calls);
  const restoreSudo = stubNeedsSudo(false);
  const restoreFs = stubCreatePreUpdateBackupFs({
    existingFixedSources: [WATCHDOGS_CONFIG_DIR, '/var/lib/mpd/mpd.conf'],
    systemdEntries: [],
  });
  try {
    const service = new BackupService();
    const result = await service.createPreUpdateBackup('mpd');
    assert.ok(result.files.includes('/var/lib/mpd/mpd.conf'));
    assert.ok(!result.files.includes('/etc/mpd.conf'));
  } finally {
    restoreRun();
    restoreSudo();
    restoreFs();
  }
});

test("createPreUpdateBackup('mympd') genuinely includes /var/lib/mympd/config in the tar archive", async () => {
  const calls: Call[] = [];
  const restoreRun = stubRun(calls);
  const restoreSudo = stubNeedsSudo(false);
  const restoreFs = stubCreatePreUpdateBackupFs({
    existingFixedSources: [dbDir, MYMPD_CONFIG_DIR],
    systemdEntries: [],
  });
  try {
    const service = new BackupService();
    const result = await service.createPreUpdateBackup('mympd');
    assert.ok(result.files.includes(MYMPD_CONFIG_DIR), `expected mympd's backup files to include ${MYMPD_CONFIG_DIR}, got: ${JSON.stringify(result.files)}`);
    assert.match(result.fileName, /^pre-mympd-\d{8}-\d{6}\.tar\.gz$/);
  } finally {
    restoreRun();
    restoreSudo();
    restoreFs();
  }
});

test("createPreUpdateBackup('shairport-sync') genuinely includes /etc/shairport-sync.conf in the tar archive", async () => {
  const calls: Call[] = [];
  const restoreRun = stubRun(calls);
  const restoreSudo = stubNeedsSudo(false);
  const restoreFs = stubCreatePreUpdateBackupFs({
    existingFixedSources: [dbDir, SHAIRPORT_SYNC_CONF],
    systemdEntries: [],
  });
  try {
    const service = new BackupService();
    const result = await service.createPreUpdateBackup('shairport-sync');
    assert.ok(result.files.includes(SHAIRPORT_SYNC_CONF), `expected shairport-sync's backup files to include ${SHAIRPORT_SYNC_CONF}, got: ${JSON.stringify(result.files)}`);
  } finally {
    restoreRun();
    restoreSudo();
    restoreFs();
  }
});

test("createPreUpdateBackup('snapserver') genuinely includes /var/lib/snapserver and the .bak file, not just the 3 original paths", async () => {
  const calls: Call[] = [];
  const restoreRun = stubRun(calls);
  const restoreSudo = stubNeedsSudo(false);
  const restoreFs = stubCreatePreUpdateBackupFs({
    existingFixedSources: [dbDir, '/etc/snapserver.conf', '/etc/snapserver.conf.bak', '/var/lib/snapserver'],
    systemdEntries: [],
  });
  try {
    const service = new BackupService();
    const result = await service.createPreUpdateBackup('snapserver');
    assert.ok(result.files.includes('/etc/snapserver.conf.bak'));
    assert.ok(result.files.includes('/var/lib/snapserver'));
  } finally {
    restoreRun();
    restoreSudo();
    restoreFs();
  }
});

test('createPreUpdateBackup() skips tar entirely when no sources exist (no files to back up)', async () => {
  const calls: Call[] = [];
  const restoreRun = stubRun(calls);
  const restoreSudo = stubNeedsSudo(false);
  const restoreFs = stubCreatePreUpdateBackupFs({
    existingFixedSources: [],
    systemdEntries: [],
  });
  try {
    const service = new BackupService();
    const result = await service.createPreUpdateBackup('snapclient');

    assert.equal(calls.some(c => c.bin === 'tar' || c.args?.[0] === 'tar'), false);
    assert.equal(result.path, '');
    assert.deepEqual(result.files, []);
  } finally {
    restoreRun();
    restoreSudo();
    restoreFs();
  }
});

// ---- sudo/non-sudo argv split: exact-argv discipline (Task 4's caught bug
// class -- a claimed-but-untested sudo split turned out false; the fix was
// requiring exact-argv assertions, not just "doesn't throw"). ----

test('ensureBackupDir() runs mkdir -p on BACKUP_DIR via argv (no sudo) when needsSudo() is false', async () => {
  const calls: Call[] = [];
  const restoreRun = stubRun(calls);
  const restoreSudo = stubNeedsSudo(false);
  try {
    const service = new BackupService();
    await (service as any).ensureBackupDir();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].bin, 'mkdir');
    assert.deepEqual(calls[0].args, ['-p', BACKUP_DIR]);
  } finally {
    restoreRun();
    restoreSudo();
  }
});

test('ensureBackupDir() sudo-gates the mkdir call via argv when needsSudo() is true', async () => {
  const calls: Call[] = [];
  const restoreRun = stubRun(calls);
  const restoreSudo = stubNeedsSudo(true);
  try {
    const service = new BackupService();
    await (service as any).ensureBackupDir();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].bin, 'sudo');
    assert.deepEqual(calls[0].args, ['mkdir', '-p', BACKUP_DIR]);
  } finally {
    restoreRun();
    restoreSudo();
  }
});

test('deleteBackup() runs rm -f on the full path via argv (no sudo) when needsSudo() is false', async () => {
  const calls: Call[] = [];
  const restoreRun = stubRun(calls);
  const restoreSudo = stubNeedsSudo(false);
  try {
    const service = new BackupService();
    await service.deleteBackup('pre-general-20260101-120000.tar.gz');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].bin, 'rm');
    assert.deepEqual(calls[0].args, ['-f', `${BACKUP_DIR}/pre-general-20260101-120000.tar.gz`]);
  } finally {
    restoreRun();
    restoreSudo();
  }
});

test('deleteBackup() sudo-gates the rm call via argv when needsSudo() is true', async () => {
  const calls: Call[] = [];
  const restoreRun = stubRun(calls);
  const restoreSudo = stubNeedsSudo(true);
  try {
    const service = new BackupService();
    await service.deleteBackup('pre-general-20260101-120000.tar.gz');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].bin, 'sudo');
    assert.deepEqual(calls[0].args, ['rm', '-f', `${BACKUP_DIR}/pre-general-20260101-120000.tar.gz`]);
  } finally {
    restoreRun();
    restoreSudo();
  }
});

test('deleteBackup() rejects an invalid backup filename BEFORE ever calling run() (existing regex guard preserved)', async () => {
  const calls: Call[] = [];
  const restoreRun = stubRun(calls);
  const restoreSudo = stubNeedsSudo(false);
  try {
    const service = new BackupService();
    await assert.rejects(() => service.deleteBackup('../../etc/passwd'), /Invalid backup name format/);
    assert.equal(calls.length, 0);
  } finally {
    restoreRun();
    restoreSudo();
  }
});

// Post-Task-65 fix: restoreBackup() no longer runs a direct in-place
// `tar -xPzf` (confirmed for real, against a hardened container, to fail
// with "Cannot open: File exists" / "Read-only file system" on any archive
// member granted INDIVIDUALLY in ReadWritePaths=, e.g. /etc/mpd.conf --
// see backup.ts's own restoreBackup() docstring for the full account). It
// now stages into a private directory under BACKUP_DIR, then merges that
// staged tree onto the real root via `cp -r -T` (which truncates existing
// files in place instead of unlinking them; NOT `-a`/`--archive`, which was
// also confirmed for real to fail trying to preserve ancestor directories'
// own metadata -- see backup.ts's own docstring), then removes the staging dir.
test('restoreBackup() stops snapserver around the copy and starts it again, so it cannot overwrite the restored state', async () => {
  const calls: Call[] = [];
  const restoreRun = stubModuleFn(execModule, 'run', async (bin: string, args: string[]) => {
    calls.push({ bin, args });
    return { stdout: args.includes('is-active') ? 'active\n' : '', stderr: '' };
  });
  const restoreSudo = stubNeedsSudo(true);
  // The archive "exists" and holds no database and no units.
  const restoreAccess = stubModuleFn(fsPromisesDefault, 'access', async (p: string) => {
    if (p.endsWith('/snapmanager.db') || p.includes('.db')) throw new Error('ENOENT');
  });
  const restoreReaddir = stubModuleFn(fsPromisesDefault, 'readdir', async () => []);
  const restoreStat = stubModuleFn(fsPromisesDefault, 'stat', async () => ({ uid: 110, gid: 111 }));
  try {
    const result = await new BackupService().restoreBackup('pre-general-20260101-120000.tar.gz');
    const stagingDir = calls[0].args[2];
    assert.ok(stagingDir.startsWith(`${BACKUP_DIR}/.restore-`), `staging dir should live under BACKUP_DIR, got: ${stagingDir}`);
    assert.deepEqual(
      calls.map(c => c.args.join(' ')),
      [
        `mkdir -p ${stagingDir}`,
        `tar -xzf ${BACKUP_DIR}/pre-general-20260101-120000.tar.gz -C ${stagingDir}`,
        'is-active snapserver.service',
        'systemctl stop snapserver.service',
        `cp -r -T ${stagingDir} /`,
        'chown -R 110:111 /var/lib/snapserver',
        'systemctl start snapserver.service',
        `rm -rf ${stagingDir}`,
      ],
    );
    assert.match(result.message, /Restored from/);
    assert.deepEqual(result.warnings, []);
  } finally {
    restoreRun();
    restoreSudo();
    restoreAccess();
    restoreReaddir();
    restoreStat();
  }
});

test('restoreBackup() leaves a stopped snapserver stopped, and starts a stopped-for-restore one even if the copy fails', async () => {
  for (const active of [false, true]) {
    const calls: string[] = [];
    const restoreRun = stubModuleFn(execModule, 'run', async (_bin: string, args: string[]) => {
      calls.push(args.join(' '));
      if (args[0] === 'cp') throw new Error('cp exited with code 1');
      return { stdout: args.includes('is-active') && active ? 'active' : 'inactive', stderr: '' };
    });
    const restoreSudo = stubNeedsSudo(true);
    const restoreAccess = stubModuleFn(fsPromisesDefault, 'access', async (p: string) => {
      if (p.includes('.db')) throw new Error('ENOENT');
    });
    const restoreReaddir = stubModuleFn(fsPromisesDefault, 'readdir', async () => []);
    try {
      await assert.rejects(() => new BackupService().restoreBackup('pre-general-20260101-120000.tar.gz'), /cp exited/);
      assert.equal(calls.includes('systemctl start snapserver.service'), active);
      assert.equal(calls.includes('systemctl stop snapserver.service'), active);
      assert.ok(calls.at(-1)!.startsWith('rm -rf '));
    } finally {
      restoreRun();
      restoreSudo();
      restoreAccess();
      restoreReaddir();
    }
  }
});

test('restoreBackup() removes the staging dir even when the tar/cp step throws', async () => {
  const calls: Call[] = [];
  const restoreSudo = stubNeedsSudo(true);
  const restoreAccess = stubModuleFn(fsPromisesDefault, 'access', async () => {});
  const restoreRun = stubModuleFn(execModule, 'run', async (bin: string, args: string[]) => {
    calls.push({ bin, args });
    if (args[0] === 'tar') throw new Error('tar exited with code 2');
    return { stdout: '', stderr: '' };
  });
  try {
    const service = new BackupService();
    await assert.rejects(
      () => service.restoreBackup('pre-general-20260101-120000.tar.gz'),
      /tar exited with code 2/,
    );
    // mkdir, tar (throws), rm -- cp never runs, but cleanup still does.
    assert.equal(calls.length, 3, `expected mkdir+tar+rm even on failure, got: ${JSON.stringify(calls)}`);
    assert.equal(calls[0].args[0], 'mkdir');
    assert.equal(calls[1].args[0], 'tar');
    assert.equal(calls[2].args[0], 'rm');
    assert.equal(calls[2].args[1], '-rf');
    assert.equal(calls[2].args[2], calls[0].args[2], 'cleanup must remove the SAME staging dir mkdir created');
  } finally {
    restoreRun();
    restoreSudo();
    restoreAccess();
  }
});

test('restoreBackup() rejects an invalid backup filename BEFORE ever calling run() (existing regex guard preserved)', async () => {
  const calls: Call[] = [];
  const restoreRun = stubRun(calls);
  const restoreSudo = stubNeedsSudo(false);
  try {
    const service = new BackupService();
    await assert.rejects(() => service.restoreBackup('not-a-backup.sh'), /Invalid backup name format/);
    assert.equal(calls.length, 0);
  } finally {
    restoreRun();
    restoreSudo();
  }
});

test('restoreBackup() rejects when the backup file does not exist on disk', async () => {
  const calls: Call[] = [];
  const restoreRun = stubRun(calls);
  const restoreSudo = stubNeedsSudo(false);
  const restoreAccess = stubModuleFn(fsPromisesDefault, 'access', async () => {
    throw new Error('ENOENT');
  });
  try {
    const service = new BackupService();
    await assert.rejects(
      () => service.restoreBackup('pre-general-20260101-120000.tar.gz'),
      /not found/,
    );
    assert.equal(calls.length, 0);
  } finally {
    restoreRun();
    restoreSudo();
    restoreAccess();
  }
});

// ---- cleanupOldBackups(): retention count (MAX_BACKUPS = 15) unchanged ----

test('cleanupOldBackups() deletes only the oldest backups beyond MAX_BACKUPS=15, keeping the newest 15', async () => {
  const calls: Call[] = [];
  const restoreRun = stubRun(calls);
  const restoreSudo = stubNeedsSudo(false);

  const names: string[] = [];
  for (let i = 1; i <= 17; i++) {
    names.push(`pre-x-20260101-${String(i).padStart(6, '0')}.tar.gz`);
  }
  const restoreReaddir = stubModuleFn(fsPromisesDefault, 'readdir', async (dir: string) => {
    if (dir === BACKUP_DIR) return names;
    throw new Error(`unexpected readdir(${dir})`);
  });

  try {
    const service = new BackupService();
    await (service as any).cleanupOldBackups();

    const rmCalls = calls.filter(c => c.bin === 'rm');
    assert.equal(rmCalls.length, 2); // 17 - MAX_BACKUPS(15) = 2 deleted
    assert.deepEqual(
      rmCalls.map(c => c.args[1]).sort(),
      [
        `${BACKUP_DIR}/pre-x-20260101-000001.tar.gz`,
        `${BACKUP_DIR}/pre-x-20260101-000002.tar.gz`,
      ].sort(),
    );
  } finally {
    restoreRun();
    restoreSudo();
    restoreReaddir();
  }
});

test('cleanupOldBackups() goes by date, whichever component a backup is for', async () => {
  const calls: Call[] = [];
  const restoreRun = stubRun(calls);
  const restoreSudo = stubNeedsSudo(false);
  const names = Array.from({ length: 15 }, (_, i) => `pre-snapserver-20260101-${String(i).padStart(6, '0')}.tar.gz`);
  names.push('pre-ffmpeg-20260601-120000.tar.gz');
  const restoreReaddir = stubModuleFn(fsPromisesDefault, 'readdir', async () => names);
  try {
    await (new BackupService() as any).cleanupOldBackups();
    assert.deepEqual(calls.filter(c => c.bin === 'rm').map(c => c.args[1]), [`${BACKUP_DIR}/pre-snapserver-20260101-000000.tar.gz`]);
  } finally {
    restoreRun();
    restoreSudo();
    restoreReaddir();
  }
});

test('a file that changed while it was archived does not fail the backup, but any other tar error does', async () => {
  const restoreSudo = stubNeedsSudo(false);
  const fail = (code: number, stderr: string) =>
    stubModuleFn(execModule, 'run', async (bin: string, args: string[]) => {
      throw new ExecError(bin, args, code, '', stderr);
    });
  const service = new BackupService() as any;
  let restoreRun = fail(1, 'tar: /opt/data/snapmanager.db-wal: file changed as we read it');
  try {
    await service.createArchive(['czf', 'x']);
    restoreRun();
    restoreRun = fail(1, 'sudo: a password is required');
    await assert.rejects(service.createArchive(['czf', 'x']), /tar/);
  } finally {
    restoreRun();
    restoreSudo();
  }
});

// ---- resolveBackupPath() / createScheduledBackup() / listBackups() type
// tagging / restoreBackup() & deleteBackup() accepting scheduled-* names
// (Task 3 of the scheduled-backups plan) ----

test('resolveBackupPath() resolves a pre-update name under BACKUP_DIR', () => {
  assert.equal(
    resolveBackupPath('pre-snapserver-20260101-120000.tar.gz'),
    `${BACKUP_DIR}/pre-snapserver-20260101-120000.tar.gz`,
  );
});

test('resolveBackupPath() resolves a scheduled name under BACKUP_DIR/scheduled', () => {
  assert.equal(
    resolveBackupPath('scheduled-20260101-120000.tar.gz'),
    `${BACKUP_DIR}/scheduled/scheduled-20260101-120000.tar.gz`,
  );
});

test('resolveBackupPath() rejects a name matching neither pattern', () => {
  assert.throws(() => resolveBackupPath('../../etc/passwd'), /Invalid backup name format/);
  assert.throws(() => resolveBackupPath('scheduled-not-a-timestamp.tar.gz'), /Invalid backup name format/);
});

// createScheduledBackup() drives collectSources('general') -- the
// union-of-everything scope -- so unlike a single-component
// createPreUpdateBackup() test, it isn't worth enumerating every fixed
// source individually here (that's already covered per-component by the
// existing createPreUpdateBackup() tests above, and 'general' is proven to
// be their union by the collectSources() tests near the top of this file).
// This helper just pretends every fixed source exists so resolveExistingSources()
// finds a non-empty set and createScheduledBackup() actually reaches tar --
// same "pretend everything exists" shape as the /^pre-/ tests' `access`
// stub, minus needing to enumerate which specific paths satisfy the assertion.
function stubGeneralBackupFs(scheduledDirEntries: string[] = []): () => void {
  const scheduledDir = `${BACKUP_DIR}/scheduled`;
  const restores = [
    stubModuleFn(fsPromisesDefault, 'access', async () => {}), // every fixed source "exists"
    stubModuleFn(fsPromisesDefault, 'readdir', async (dir: string) => {
      if (dir === SYSTEMD_DIR) return [];
      if (dir === scheduledDir) return scheduledDirEntries;
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    }),
    stubModuleFn(fsPromisesDefault, 'stat', async () => ({ size: 4096 })),
  ];
  return () => restores.forEach(r => r());
}

test('createScheduledBackup() tars into BACKUP_DIR/scheduled with a scheduled-* name', async () => {
  const calls: Call[] = [];
  const restoreRun = stubRun(calls);
  const restoreSudo = stubNeedsSudo(false);
  const restoreFs = stubGeneralBackupFs();
  try {
    const service = new BackupService();
    const result = await service.createScheduledBackup(7);
    assert.match(result.fileName, /^scheduled-\d{8}-\d{6}\.tar\.gz$/);
    assert.equal(result.path, `${BACKUP_DIR}/scheduled/${result.fileName}`);
    const tarCall = calls.find(c => c.bin === 'tar');
    assert.ok(tarCall, 'tar must be invoked');
    assert.ok(tarCall!.args.includes(result.path), 'tar must archive into the scheduled subdirectory');
  } finally {
    restoreFs();
    restoreRun();
    restoreSudo();
  }
});

test("createScheduledBackup() also chowns the archive back to this process's own uid:gid (same EACCES-on-download fix as createPreUpdateBackup())", async () => {
  const calls: Call[] = [];
  const restoreRun = stubRun(calls);
  const restoreSudo = stubNeedsSudo(true);
  const restoreFs = stubGeneralBackupFs();
  try {
    const service = new BackupService();
    const result = await service.createScheduledBackup(7);

    const chownCall = calls.find(c => c.args[0] === 'chown');
    assert.ok(chownCall, 'chown must be invoked');
    assert.equal(chownCall!.bin, 'sudo');
    assert.deepEqual(chownCall!.args, ['chown', `${process.getuid!()}:${process.getgid!()}`, result.path]);
  } finally {
    restoreFs();
    restoreRun();
    restoreSudo();
  }
});

test('createScheduledBackup() prunes only within the scheduled subdirectory, honoring retainCount', async () => {
  const scheduledDir = `${BACKUP_DIR}/scheduled`;
  const calls: Call[] = [];
  const restoreRun = stubRun(calls);
  const restoreSudo = stubNeedsSudo(false);
  const restoreFs = stubGeneralBackupFs([
    'scheduled-20260101-000000.tar.gz',
    'scheduled-20260102-000000.tar.gz',
    'scheduled-20260103-000000.tar.gz',
  ]);
  try {
    const service = new BackupService();
    await service.createScheduledBackup(2); // retain 2 of the 3 pre-existing + the new one
    const rmCalls = calls.filter(c => c.bin === 'rm');
    assert.ok(
      rmCalls.some(c => c.args.includes(`${scheduledDir}/scheduled-20260101-000000.tar.gz`)),
      'the oldest scheduled backup beyond retainCount must be removed',
    );
    assert.ok(
      !rmCalls.some(c => c.args.some(a => a.startsWith(`${BACKUP_DIR}/pre-`))),
      'pruning must never touch the pre-update pool',
    );
  } finally {
    restoreFs();
    restoreRun();
    restoreSudo();
  }
});

test('listBackups() tags entries with their type and reads both pools', async () => {
  const restoreReaddir = stubModuleFn(fsPromisesDefault, 'readdir', async (dir: string) => {
    if (dir === BACKUP_DIR) return ['pre-snapserver-20260101-120000.tar.gz'];
    if (dir === `${BACKUP_DIR}/scheduled`) return ['scheduled-20260102-090000.tar.gz'];
    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  });
  const restoreStat = stubModuleFn(fsPromisesDefault, 'stat', async () => ({
    size: 42,
    mtime: new Date('2026-01-01T00:00:00.000Z'),
  }));
  const restoreRun = stubRun([]);
  const restoreSudo = stubNeedsSudo(false);
  try {
    const service = new BackupService();
    const entries = await service.listBackups();
    const preUpdate = entries.find(e => e.name === 'pre-snapserver-20260101-120000.tar.gz');
    const scheduled = entries.find(e => e.name === 'scheduled-20260102-090000.tar.gz');
    assert.equal(preUpdate?.type, 'pre-update');
    assert.equal(scheduled?.type, 'scheduled');
  } finally {
    restoreReaddir();
    restoreStat();
    restoreRun();
    restoreSudo();
  }
});

test('deleteBackup() accepts a scheduled-* name and resolves it under the scheduled subdirectory', async () => {
  const calls: Call[] = [];
  const restoreRun = stubRun(calls);
  const restoreSudo = stubNeedsSudo(false);
  try {
    const service = new BackupService();
    await service.deleteBackup('scheduled-20260101-120000.tar.gz');
    const rmCall = calls.find(c => c.bin === 'rm');
    assert.ok(rmCall!.args.includes(`${BACKUP_DIR}/scheduled/scheduled-20260101-120000.tar.gz`));
  } finally {
    restoreRun();
    restoreSudo();
  }
});

test('restoreBackup() rejects a scheduled-* name whose backup file does not exist, via the same resolveBackupPath() path resolution', async () => {
  const restoreRun = stubRun([]);
  const restoreSudo = stubNeedsSudo(false);
  const restoreAccess = stubModuleFn(fsPromisesDefault, 'access', async () => {
    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); // "not found" -- proves it looked in the RIGHT (scheduled) path and found nothing, not that it looked in the wrong path and got lucky
  });
  try {
    const service = new BackupService();
    await assert.rejects(
      service.restoreBackup('scheduled-20260101-120000.tar.gz'),
      /scheduled-20260101-120000\.tar\.gz not found/,
    );
  } finally {
    restoreAccess();
    restoreRun();
    restoreSudo();
  }
});
