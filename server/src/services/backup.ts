// Shell-free wrapper around backup creation/restore/cleanup, built on top of
// `platform/exec.ts`'s `run()` (argv arrays only, no shell -- see that
// file's header). Task 10 migration -- see docs/superpowers/sdd/
// task-10-report.md for the full writeup.
//
// This file's shell-command-injection risk was already lower than
// services/pipeSources.ts's or services/tools.ts's before this migration:
// the only two places outside input reaches this file (`restoreBackup()`
// and `deleteBackup()`) are already guarded by the
// `/^pre-[a-z\-]+-\d{8}-\d{6}\.tar\.gz$/` filename regex below, unchanged
// by this task. Still, every command here used to be built via
// `child_process.exec()` string interpolation -- this migrates every call
// site onto `platform/exec.ts`'s argv-based `run()` for consistency and to
// close `check-no-shell-injection.sh` across the codebase.

import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { run, needsSudo, ExecError, type RunOptions } from '../platform/exec';
import { control, daemonReload, isActive } from '../platform/systemd';
import { KeyedMutex } from '../platform/mutex';
import db, { dbDir, dbPath } from '../database';
import { importDatabase } from './dbImport';
import { WATCHDOGS_CONFIG_DIR } from './watchdog';
import { MPD_CONF_PATHS } from './pipeSources';

export const BACKUP_DIR = '/var/backups/snapmanager';
export const SNAPSERVER_UNIT = 'snapserver.service';
export const SNAPSERVER_STATE_DIR = '/var/lib/snapserver';
/** Units this app generates, which a restore may have to bring back. */
const MANAGED_UNIT_RE = /^(snapclient-manager|snapcast-radio)-.*\.service$/;

/** One restore at a time: each stops and starts the same services. */
export const restoreLock = new KeyedMutex();

export interface RestoreResult {
  message: string;
  /** Steps that failed after the files were already in place. */
  warnings: string[];
}
const MAX_BACKUPS = 15;

/** The database, its history and snapserver's state can take more than run()'s 30 s default on an SD card. */
const ARCHIVE_RUN_OPTS: RunOptions = { timeoutMs: 10 * 60 * 1000 };

const SCHEDULED_BACKUP_DIR = `${BACKUP_DIR}/scheduled`;
const MAX_SCHEDULED_BACKUPS_FALLBACK = 7; // only used if a caller ever omits retainCount

const PRE_UPDATE_NAME_RE = /^pre-[a-z\-]+-\d{8}-\d{6}\.tar\.gz$/;
const SCHEDULED_NAME_RE = /^scheduled-\d{8}-\d{6}\.tar\.gz$/;

/** The `YYYYMMDD-HHMMSS` part of an archive name. */
function backupTimestamp(name: string): string {
  return /\d{8}-\d{6}(?=\.tar\.gz$)/.exec(name)?.[0] ?? '';
}

/**
 * Resolves a backup file name to its full path, validating it against
 * BOTH known naming schemes -- the original `pre-<component>-<ts>.tar.gz`
 * (lives directly under BACKUP_DIR) and the new
 * `scheduled-<ts>.tar.gz` (lives under BACKUP_DIR/scheduled). Exported so
 * routes/system.ts's download route can resolve+validate the same way
 * restoreBackup()/deleteBackup() do below, instead of duplicating the
 * regex/path logic a third time.
 */
export function resolveBackupPath(name: string): string {
  if (PRE_UPDATE_NAME_RE.test(name)) return `${BACKUP_DIR}/${name}`;
  if (SCHEDULED_NAME_RE.test(name)) return `${SCHEDULED_BACKUP_DIR}/${name}`;
  throw new Error('Invalid backup name format');
}

// The directory `resolveExistingSources()` scans for dynamically-named
// managed unit files (`snapclient-manager-*.service`,
// `snapcast-radio-*.service`) -- see that function's docstring for why
// this is now an `fs.readdir()` + regex scan instead of a shell `ls` glob.
const SYSTEMD_DIR = '/etc/systemd/system';

// myMPD's own config directory -- confirmed real (not invented) via
// services/system.ts's getMympdInfo(), which already reads
// `/var/lib/mympd/config/http_port` from here; that's myMPD's default
// data/config directory on a Debian/OBS-repo install (Task 60
// investigation). No existing service module exports a named constant for
// this (unlike WATCHDOGS_CONFIG_DIR/MPD_CONF_PATHS/dbDir above), and
// system.ts already depends on backup.ts (importing the other direction
// would be circular), so this is defined locally here instead.
const MYMPD_CONFIG_DIR = '/var/lib/mympd/config';

// shairport-sync's real config file. Confirmed (not assumed) by reading
// the actual upstream build this app's own server/scripts/install-shairport-sync.sh
// invokes: `./configure --sysconfdir=/etc ...` (no `--without-configfiles`),
// and shairport-sync's own configure.ac defaults `with_configfiles` to
// `yes`, so `make install` runs its `config-file-install-local` target,
// which writes `$(sysconfdir)/shairport-sync.conf` (i.e. `/etc/shairport-sync.conf`
// given `--sysconfdir=/etc`) if one doesn't already exist, alongside a
// `.sample` copy. This is a real, persistent config file this app's
// install path creates, not an invented path (Task 60 investigation).
const SHAIRPORT_SYNC_CONF = '/etc/shairport-sync.conf';

export type BackupComponent =
  | 'snapserver'
  | 'snapclient'
  | 'snap-ctrl'
  | 'shairport-sync'
  | 'mpd'
  | 'mympd'
  | 'ffmpeg'
  | 'node'
  | 'general';

export interface BackupResult {
  path: string;
  fileName: string;
  size: number;
  timestamp: string;
  components: string[];
  files: string[];
}

export interface BackupEntry {
  name: string;
  size: number;
  mtime: string;
  components: string[];
  type: 'pre-update' | 'scheduled';
}

export class BackupService {
  /**
   * Runs `bin` with `args` via `platform/exec.ts`'s `run()`, sudo-prefixed
   * following the idiom established in `platform/systemd.ts`'s internal
   * `systemctl()` helper: `needsSudo() ? run('sudo', [bin, ...args]) :
   * run(bin, args)`. Every mutating command this service issues (`mkdir`,
   * `tar`, `chmod`, `rm`) needs root on a normal Debian install (`/var/
   * backups/snapmanager` and `/etc/systemd/system` are root-owned), so
   * unlike `platform/systemd.ts`'s read/write split (`activeState()` never
   * sudo-prefixes; `control()` always does), every call site in this file
   * sudo-gates via `needsSudo()` -- there is no unprivileged variant here.
   */
  privileged(bin: string, args: string[], opts?: RunOptions): Promise<{ stdout: string; stderr: string }> {
    return needsSudo() ? run('sudo', [bin, ...args], opts) : run(bin, args, opts);
  }

  /**
   * Creates an archive. tar exits 1 when a file changed while it was read,
   * which the live database or a log can do at any time; the archive is
   * complete, so that is a warning. sudo's own failures also exit 1, hence
   * the check on the message.
   */
  private async createArchive(args: string[]): Promise<void> {
    try {
      await this.privileged('tar', args, ARCHIVE_RUN_OPTS);
    } catch (err) {
      const onlyChangedFiles =
        err instanceof ExecError && err.exitCode === 1 && /file changed as we read it|File removed before we read it/.test(err.stderr);
      if (!onlyChangedFiles) throw err;
      console.warn('[backup] Some files changed while they were being archived:', err.stderr.trim());
    }
  }

  private async pathExists(p: string): Promise<boolean> {
    try {
      await fs.access(p);
      return true;
    } catch {
      return false;
    }
  }

  private async ensureBackupDir(): Promise<void> {
    await this.privileged('mkdir', ['-p', BACKUP_DIR]);
  }

  /**
   * `tar`/`chmod` above both run via `privileged()`, which sudo-prefixes
   * them whenever `needsSudo()` is true -- i.e. on a normal hardened
   * install, where this whole Node process runs as the unprivileged
   * `snapmanager` service account (scripts/install.sh's systemd unit sets
   * `User=snapmanager`; see platform/exec.ts's `needsSudo()`), not root.
   * `sudo tar`/`sudo chmod 600` create the archive owned by root:root --
   * fine for every OTHER consumer of these files (restoreBackup()'s `sudo
   * tar -x`/deleteBackup()'s `sudo rm` both run as root too, so root:root
   * 600 never blocks them), but routes/system.ts's download route reads
   * the file's CONTENTS directly via a plain, unprivileged
   * `fs.createReadStream()` -- deliberately not sudo-wrapped, since piping
   * a spawned `sudo cat`'s stdout through the response is unnecessary
   * complexity for a read-only path. `open()` for read on a root:root
   * mode-600 file, called as `snapmanager`, is a plain EACCES -- the
   * unhandled version of that exact failure was the process-crashing bug
   * this same file's download route just got fixed for (see
   * routes/system.ts's `GET /backups/download/:name`); this is what
   * causes the EACCES in the first place. `chown`s the just-created
   * archive to THIS process's own (real, unprivileged) uid/gid --
   * `process.getuid()`/`getgid()` reflect the actual `snapmanager`
   * account regardless of any individual command being run through sudo --
   * so the download route's later same-process read succeeds while the
   * file stays owner-only (600) and unreadable by any OTHER local
   * account. When this process already runs as root (`needsSudo()` false
   * -- e.g. local dev run as root), `getuid()`/`getgid()` are already 0,
   * so this is a harmless root:root-to-root:root no-op.
   */
  async chownToSelf(fullPath: string, recursive = false): Promise<void> {
    const uid = process.getuid?.();
    const gid = process.getgid?.();
    if (uid === undefined || gid === undefined) return;
    await this.privileged('chown', [...(recursive ? ['-R'] : []), `${uid}:${gid}`, fullPath]);
  }

  private async ensureScheduledBackupDir(): Promise<void> {
    await this.privileged('mkdir', ['-p', SCHEDULED_BACKUP_DIR]);
  }

  private formatTimestamp(): string {
    const d = new Date();
    const pad = (n: number, len = 2) => String(n).padStart(len, '0');
    return (
      `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}` +
      `-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`
    );
  }

  /**
   * Task 60: genuinely component-aware source collection -- the structural
   * fix for Task 59 review Finding 1 (`.superpowers/sdd/task-59-review.md`),
   * which caught this method building the SAME `sources` array (always
   * `/etc/snapserver.conf*` + `/etc/snapclient-manager`) regardless of
   * `component`. A pre-install backup for mpd/mympd/shairport-sync never
   * contained anything relevant to those packages, so
   * `verifyServiceOrRollback()` in system.ts had to treat them the same as
   * "no backup exists" rather than risk a misleadingly-labeled rollback
   * (see `NO_COMPONENT_SPECIFIC_BACKUP_PKGS` there). This task closes that
   * loop: each component below gets ONLY the fixed paths and dynamic unit
   * patterns genuinely relevant to it (verified against the real managing
   * code, not guessed -- see each path's own comment), except for two
   * cross-cutting sources included in EVERY backup regardless of
   * `component`:
   *   - `dbDir` (services/database.ts): the manager's own SQLite database
   *     directory. Restoring any single component without also being able
   *     to restore the manager's own data/config history alongside it
   *     would be an incomplete rollback.
   *   - `WATCHDOGS_CONFIG_DIR` (services/watchdog.ts, `/etc/snapcast-manager`):
   *     this app's own persisted config directory.
   *   - The `snapcast-radio-*.service` dynamic unit pattern (services/
   *     pipeSources.ts's `getSystemdServiceName()`): pipe/radio source
   *     DEFINITIONS live in the manager's own database (already covered by
   *     `dbDir` above), but the generated systemd unit FILES are
   *     filesystem state this app creates independently of any single
   *     installable package (there is no "pipe-source" `BackupComponent`
   *     or `PackageName` at all) -- so they're captured in every backup
   *     rather than gated to one component, matching the plan item's
   *     unqualified "unidades gestionadas" (managed units) wording.
   *
   * `'general'` (the fallback `mapToComponent()` uses only for a package it
   * doesn't recognize at all) deliberately becomes the UNION of every
   * component-specific branch below -- broadest-but-safe, since an unknown
   * target gives no way to tell which subset would actually be relevant.
   *
   * `ffmpeg` and `node` get ONLY the cross-cutting sources: neither has an
   * app-managed config file this codebase creates, writes, or reads
   * anywhere (verified by grepping services/system.ts's installer/updater
   * bodies for both) -- they're plain CLI tools/runtimes with no
   * persistent state of their own to back up.
   */
  private collectSources(component: BackupComponent): {
    sources: string[];
    components: string[];
    dynamicUnitPatterns: RegExp[];
  } {
    const sources: string[] = [];
    const components: string[] = [];
    const dynamicUnitPatterns: RegExp[] = [];

    const includeAll = component === 'general';

    // ---- cross-cutting: every component ----
    sources.push(dbDir);
    components.push('snapmanager-data');
    sources.push(WATCHDOGS_CONFIG_DIR);
    components.push('snapmanager-config');
    // snapserver's own persistent data directory (server.json -- volumes,
    // client/group state -- plus its single-slot rotating backup file),
    // confirmed real via system.ts's own executeDebUpdate()/setup code,
    // which creates, chowns, and purges /var/lib/snapserver. Moved out of
    // the snapserver-only branch below: this is STATE, and every backup
    // (whatever component triggered it) should be able to restore it --
    // losing zone/group/volume state to a same-day mpd update would be a
    // silent regression a user would only discover much later.
    sources.push('/var/lib/snapserver');
    components.push('snapmanager-data');
    dynamicUnitPatterns.push(/^snapcast-radio-.*\.service$/);

    // ---- snapserver: /etc/snapserver.conf* only -- /var/lib/snapserver
    // (state) moved to the cross-cutting block above. ----
    if (component === 'snapserver' || includeAll) {
      sources.push(
        '/etc/snapserver.conf',
        '/etc/snapserver.conf.base',
        '/etc/snapserver.conf.d',
        '/etc/snapserver.conf.bak',
      );
      components.push('snapserver-config');
    }

    // ---- snapclient: /etc/snapclient-manager (already there, the
    // per-instance env-file directory snapclientInstances.ts manages) plus
    // /etc/default/snapclient (the legacy single-instance config
    // routes/config.ts actively reads/writes) and the dynamic
    // snapclient-manager-*.service unit scan (already there). ----
    if (component === 'snapclient' || includeAll) {
      sources.push('/etc/snapclient-manager', '/etc/default/snapclient');
      components.push('snapclient-config');
      dynamicUnitPatterns.push(/^snapclient-manager-.*\.service$/);
    }

    if (component === 'snap-ctrl' || includeAll) {
      sources.push('/usr/share/snapserver/snap-ctrl');
      components.push('snap-ctrl-install');
    }

    // ---- mpd: MPD_CONF_PATHS (primary /etc/mpd.conf, fallback
    // /var/lib/mpd/mpd.conf -- pipeSources.ts's own findMpdConf() already
    // treats these as an ordered fallback pair; resolveExistingSources()'s
    // per-path existence filter naturally keeps only whichever one(s)
    // actually exist, reproducing the same fallback semantics without any
    // special-casing here). ----
    if (component === 'mpd' || includeAll) {
      sources.push(...MPD_CONF_PATHS);
      components.push('mpd-config');
    }

    // ---- mympd: its own config directory (see MYMPD_CONFIG_DIR's
    // comment above this class for how this was confirmed real). ----
    if (component === 'mympd' || includeAll) {
      sources.push(MYMPD_CONFIG_DIR);
      components.push('mympd-config');
    }

    // ---- shairport-sync: its real config file (see SHAIRPORT_SYNC_CONF's
    // comment above this class for how this was confirmed real, not
    // assumed). ----
    if (component === 'shairport-sync' || includeAll) {
      sources.push(SHAIRPORT_SYNC_CONF);
      components.push('shairport-sync-config');
    }

    return { sources, components: Array.from(new Set(components)), dynamicUnitPatterns };
  }

  /**
   * Resolves which of `sources` (fixed, hardcoded paths from
   * `collectSources()`) actually exist on disk, PLUS any dynamically-named
   * managed unit files under `/etc/systemd/system` matching ANY of
   * `dynamicUnitPatterns` (also decided by `collectSources()`, per
   * component -- Task 60 generalized this from a single hardcoded
   * `snapclient-manager-*.service` pattern into a caller-supplied list so
   * the directory is genuinely only scanned for patterns relevant to the
   * component being backed up; an empty list skips the scan, and thus the
   * `fs.readdir()` call, entirely).
   *
   * The dynamic-unit part used to be a shell glob:
   *   `${SUDO}ls -1 /etc/systemd/system/snapclient-manager-*.service 2>/dev/null || true`
   * Shell globbing (`*`) only expands inside an actual shell -- argv-based
   * `execFile`/`run()` CANNOT replicate this (passing the literal string
   * `'snapclient-manager-*.service'` as an argv element to `ls` would not
   * expand it; `ls` would just fail to find a file with that literal
   * name). Reintroducing a shell call to preserve the glob would undo the
   * entire point of this migration, so instead this lists the directory
   * with `fs.promises.readdir()` and filters the entries in-process with
   * regexes equivalent to each glob pattern (`^snapclient-manager-.*\.service$`
   * for `snapclient-manager-*.service`, `^snapcast-radio-.*\.service$` for
   * `snapcast-radio-*.service`), then maps each match back to its full path
   * under `SYSTEMD_DIR`. This is simpler, safer, and more idiomatic Node
   * than shelling out to `ls` ever was.
   *
   * Equivalence with the original shell behavior:
   *  - Match semantics: shell glob `*` matches any sequence of characters
   *    (excluding `/`, irrelevant here since we're only matching bare
   *    filenames within one directory) -- `.*` in each regex is the exact
   *    same "any characters" semantics for a single path segment.
   *  - Zero matches: the original appended `|| true` specifically so an
   *    empty/no-match `ls` (which exits non-zero when its glob expands to
   *    nothing, because the shell passes the literal unexpanded pattern to
   *    `ls` and `ls` reports "no such file") was swallowed into empty
   *    stdout rather than aborting the whole backup. Here, zero regex
   *    matches naturally produces zero appended paths -- no special-casing
   *    needed.
   *  - Directory missing/unreadable: the original's `2>/dev/null || true`
   *    swallows `ls`'s stderr and lets `|| true` force a zero exit
   *    regardless of the underlying reason (directory missing, permission
   *    denied, ...) -- the effect is "found nothing" either way. The
   *    try/catch below reproduces that exact "found nothing" outcome for
   *    ANY `fs.readdir()` failure (ENOENT, EACCES, or anything else),
   *    without needing sudo -- `/etc/systemd/system` is world-readable on a
   *    normal Debian install, and even a hardened install that restricted
   *    it would need the same underlying permission via any listing method,
   *    shell-based or not.
   */
  private async resolveExistingSources(sources: string[], dynamicUnitPatterns: RegExp[] = []): Promise<string[]> {
    const existing: string[] = [];
    for (const src of sources) {
      if (await this.pathExists(src)) existing.push(src);
    }
    if (dynamicUnitPatterns.length === 0) return existing;
    try {
      const entries = await fs.readdir(SYSTEMD_DIR);
      for (const entry of entries) {
        if (dynamicUnitPatterns.some(pattern => pattern.test(entry))) {
          existing.push(`${SYSTEMD_DIR}/${entry}`);
        }
      }
    } catch {
      // Directory missing/unreadable -- treat as "found nothing", exactly
      // like the original shell command's `2>/dev/null || true`.
    }
    return existing;
  }

  async createPreUpdateBackup(component: BackupComponent): Promise<BackupResult> {
    await this.ensureBackupDir();

    const { sources, components, dynamicUnitPatterns } = this.collectSources(component);
    const existing = await this.resolveExistingSources(sources, dynamicUnitPatterns);

    if (existing.length === 0) {
      console.warn(`[backup] No existing files to back up for ${component}; skipping.`);
      return {
        path: '',
        fileName: '',
        size: 0,
        timestamp: this.formatTimestamp(),
        components,
        files: [],
      };
    }

    const fileName = `pre-${component}-${this.formatTimestamp()}.tar.gz`;
    const fullPath = `${BACKUP_DIR}/${fileName}`;

    // Argv-based `run()` needs no manual quoting at all: each element of
    // this array is passed to execFile as a literal argument, spaces and
    // all -- unlike the old shell-string approach, there is no quoting
    // logic here to get wrong.
    const archiveArgs: string[] = ['czf', fullPath, '--absolute-names', ...existing];
    await this.createArchive(archiveArgs);

    await this.privileged('chmod', ['600', fullPath]);
    await this.chownToSelf(fullPath);

    const stat = await fs.stat(fullPath).catch(() => null);
    if (!stat) throw new Error(`Backup file ${fullPath} could not be stat'd`);

    await this.cleanupOldBackups();

    console.log(`[backup] Created ${fullPath} (${stat.size} bytes) covering: ${components.join(', ')}`);

    return {
      path: fullPath,
      fileName,
      size: stat.size,
      timestamp: this.formatTimestamp(),
      components,
      files: existing,
    };
  }

  /**
   * Full disaster-recovery backup: reuses collectSources('general') -- the
   * same union-of-everything scope the 'general' BackupComponent already
   * produces for an unrecognized package -- so a scheduled backup always
   * covers every managed component's config plus the manager's own
   * data/config and snapserver's state (Task 1 moved that into the
   * cross-cutting block collectSources() always includes).
   *
   * Stored under its own SCHEDULED_BACKUP_DIR subdirectory with its own
   * retainCount-based retention (caller-supplied, from
   * BackupScheduleService's persisted config), independent of
   * createPreUpdateBackup()'s MAX_BACKUPS=15 pool -- a burst of scheduled
   * runs can never evict a recent pre-update backup, or vice versa.
   */
  async createScheduledBackup(retainCount: number = MAX_SCHEDULED_BACKUPS_FALLBACK): Promise<BackupResult> {
    await this.ensureScheduledBackupDir();

    const { sources, components, dynamicUnitPatterns } = this.collectSources('general');
    const existing = await this.resolveExistingSources(sources, dynamicUnitPatterns);

    if (existing.length === 0) {
      console.warn('[backup] No existing files to back up for scheduled backup; skipping.');
      return {
        path: '',
        fileName: '',
        size: 0,
        timestamp: this.formatTimestamp(),
        components,
        files: [],
      };
    }

    const fileName = `scheduled-${this.formatTimestamp()}.tar.gz`;
    const fullPath = `${SCHEDULED_BACKUP_DIR}/${fileName}`;

    const archiveArgs: string[] = ['czf', fullPath, '--absolute-names', ...existing];
    await this.createArchive(archiveArgs);
    await this.privileged('chmod', ['600', fullPath]);
    await this.chownToSelf(fullPath);

    const stat = await fs.stat(fullPath).catch(() => null);
    if (!stat) throw new Error(`Backup file ${fullPath} could not be stat'd`);

    await this.cleanupOldScheduledBackups(retainCount);

    console.log(`[backup] Created scheduled backup ${fullPath} (${stat.size} bytes) covering: ${components.join(', ')}`);

    return {
      path: fullPath,
      fileName,
      size: stat.size,
      timestamp: this.formatTimestamp(),
      components,
      files: existing,
    };
  }

  /** Same sort-by-filename-then-slice approach as cleanupOldBackups(),
   * scoped to SCHEDULED_BACKUP_DIR and driven by the caller-supplied
   * retainCount instead of the fixed MAX_BACKUPS. */
  private async cleanupOldScheduledBackups(retainCount: number): Promise<void> {
    try {
      const files = await fs.readdir(SCHEDULED_BACKUP_DIR);
      const backups = files.filter(f => SCHEDULED_NAME_RE.test(f)).sort();
      if (backups.length > retainCount) {
        const toDelete = backups.slice(0, backups.length - retainCount);
        for (const f of toDelete) {
          await this.privileged('rm', ['-f', `${SCHEDULED_BACKUP_DIR}/${f}`]).catch(() => {});
        }
      }
    } catch (err) {
      console.warn('[backup] Scheduled backup cleanup failed:', err);
    }
  }

  private async cleanupOldBackups(): Promise<void> {
    try {
      const files = await fs.readdir(BACKUP_DIR);
      const backups = files
        .filter(f => f.startsWith('pre-') && f.endsWith('.tar.gz'))
        // By date, not by name: names start with the component, so sorting
        // them would delete a new pre-ffmpeg backup before an old pre-snapserver.
        .sort((a, b) => backupTimestamp(a).localeCompare(backupTimestamp(b)));
      if (backups.length > MAX_BACKUPS) {
        const toDelete = backups.slice(0, backups.length - MAX_BACKUPS);
        for (const f of toDelete) {
          await this.privileged('rm', ['-f', `${BACKUP_DIR}/${f}`]).catch(() => {});
        }
      }
    } catch (err) {
      console.warn('[backup] Cleanup failed:', err);
    }
  }

  async listBackups(): Promise<BackupEntry[]> {
    const [preUpdate, scheduled] = await Promise.all([
      this.listBackupsIn(BACKUP_DIR, PRE_UPDATE_NAME_RE, 'pre-update'),
      this.listBackupsIn(SCHEDULED_BACKUP_DIR, SCHEDULED_NAME_RE, 'scheduled'),
    ]);
    return [...preUpdate, ...scheduled].sort((a, b) => b.mtime.localeCompare(a.mtime));
  }

  private async listBackupsIn(dir: string, nameRe: RegExp, type: BackupEntry['type']): Promise<BackupEntry[]> {
    if (type === 'pre-update') await this.ensureBackupDir();
    else await this.ensureScheduledBackupDir();
    try {
      const files = await fs.readdir(dir);
      const result: BackupEntry[] = [];
      for (const f of files) {
        if (!nameRe.test(f)) continue;
        const fullPath = `${dir}/${f}`;
        const stat = await fs.stat(fullPath).catch(() => null);
        if (!stat) continue;
        const componentMatch = f.match(/^pre-([a-z\-]+)-/);
        result.push({
          name: f,
          size: stat.size,
          mtime: stat.mtime.toISOString(),
          components: componentMatch ? [componentMatch[1]] : [],
          type,
        });
      }
      return result;
    } catch {
      return [];
    }
  }

  /**
   * Post-Task-65 fix (found while verifying the missing-`tar`-sudoers-grant
   * fix end-to-end against a real hardened container): restores via a
   * staging directory + `cp -r -T`, NOT a direct `tar -xPzf` in place.
   *
   * A direct in-place `tar -xPzf <archive>` fails against a real hardened
   * (`snapmanager`, `ProtectSystem=strict`) install for any archive member
   * that is granted INDIVIDUALLY in `ReadWritePaths=` rather than via its
   * containing directory -- e.g. `/etc/mpd.conf`, `/etc/snapserver.conf`,
   * `/etc/snapserver.conf.base`, `/etc/snapserver.conf.bak` (their
   * containing directory, `/etc` itself, deliberately stayed read-only
   * before this same fix pass's `ReadWritePaths=` widening -- see this same
   * reasoning already documented on `installPrivilegedFile()` in
   * `platform/files.ts` and in SECURITY.md's post-Task-24
   * `installPrivilegedFile()` note). GNU tar's default overwrite behavior
   * `unlink()`s the existing destination before recreating it, which needs
   * WRITE permission on the file's PARENT DIRECTORY, not just the file
   * itself -- confirmed for real against a hardened container: `sudo tar
   * -xPzf` on an archive containing `/etc/mpd.conf` fails with `tar:
   * /etc/mpd.conf: Cannot open: File exists` (or `Read-only file system`
   * with `--overwrite`, which skips the confirmation prompt but still
   * attempts the same unlink-based open). `cp` onto an EXISTING destination
   * file instead truncates the existing inode in place -- no directory
   * write needed -- exactly the technique `installPrivilegedFile()` already
   * relies on for the identical reason.
   *
   * `-r` (recursive), NOT `-a`/`--archive`: confirmed for real that `-a`
   * (which additionally tries to preserve mode/ownership/timestamps on
   * EVERY directory it recurses through, not just the archive's own
   * members) fails here too -- `cp -a -T <staged> /` recurses through real,
   * pre-existing ANCESTOR directories on the way to each member (`/`,
   * `/opt`, `/opt/snapcast-manager`, ...) and tries to `utime()`/`chmod()`
   * each one to match the staging copy, which needs write permission on
   * THEIR metadata too and fails with `Read-only file system` even though
   * the actual member files were already copied successfully. Plain `-r`
   * only copies file CONTENTS (truncating each already-existing
   * destination in place, same as above) without touching any ancestor
   * directory's own metadata -- there is nothing worth preserving there
   * anyway, since every real destination file already had correct
   * permissions/ownership before this restore ever ran.
   *
   * Every path an archive here can contain already existed on disk at
   * backup time (`collectSources()`/`resolveExistingSources()` only ever
   * back up pre-existing paths), so this restore only ever OVERWRITES
   * already-present files/directories -- it never needs to create a new
   * directory entry in a read-only location, which is the one case this
   * approach would not cover.
   */
  async restoreBackup(backupName: string): Promise<RestoreResult> {
    const fullPath = resolveBackupPath(backupName);
    if (!(await this.pathExists(fullPath))) {
      throw new Error(`Backup ${backupName} not found`);
    }
    return restoreLock.withLock('restore', () => this.applyBackup(fullPath));
  }

  private async applyBackup(fullPath: string): Promise<RestoreResult> {
    // Staged under BACKUP_DIR (already fully read-write, no individually-
    // granted-file restrictions there), so extracting into it never hits
    // the problem this whole approach exists to avoid.
    const stagingDir = `${BACKUP_DIR}/.restore-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const warnings: string[] = [];
    let tmpDir: string | null = null;
    await this.privileged('mkdir', ['-p', stagingDir]);
    try {
      // Member names were stored WITH their leading `/` (the archive was
      // created with `--absolute-names`). Extracting WITHOUT `-P` here
      // strips that leading `/` and places members relative to `-C`, i.e.
      // under stagingDir -- `-P` would keep them absolute and tar would
      // write straight back to the real paths, defeating the staging step
      // entirely.
      await this.privileged('tar', ['-xzf', fullPath, '-C', stagingDir], ARCHIVE_RUN_OPTS);

      // The database is open in this process: take it out of the tree that
      // gets copied over the filesystem and import its rows instead.
      tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'snapmanager-restore-'));
      const backupDb = await this.takeStagedDatabase(stagingDir, tmpDir);
      const units = await this.stagedUnits(stagingDir);

      // snapserver keeps its state in memory and writes server.json when it
      // changes and on shutdown, so it must be down while the file is copied.
      const snapserverWasActive = await isActive(SNAPSERVER_UNIT);
      if (snapserverWasActive) await control(SNAPSERVER_UNIT, 'stop');
      try {
        // `-r` (recursive, content only -- see this method's own docstring
        // for why NOT `-a`/`--archive`) `-T` (treat DEST as the literal
        // target, not "copy SRC INTO DEST") merges the staged tree onto the
        // real root filesystem, overwriting each already-existing
        // file/directory's CONTENT via truncation -- never unlinking, never
        // touching ancestor directory metadata.
        await this.privileged('cp', ['-r', '-T', stagingDir, '/'], ARCHIVE_RUN_OPTS);
        if (await this.pathExists(`${stagingDir}${SNAPSERVER_STATE_DIR}`)) {
          await this.restoreStateOwnership();
        }
        if (backupDb) importDatabase(db, backupDb);
        await this.reviveUnits(units, warnings);
      } finally {
        if (snapserverWasActive) await control(SNAPSERVER_UNIT, 'start');
      }
    } finally {
      await this.privileged('rm', ['-rf', stagingDir]).catch(() => {});
      if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
    return { message: `Restored from ${fullPath}`, warnings };
  }

  /** Files `cp` had to create are root's; give them back to snapserver,
   * using whoever owns the state directory itself. */
  async restoreStateOwnership(): Promise<void> {
    const owner = await fs.stat(SNAPSERVER_STATE_DIR).catch(() => null);
    if (!owner) return;
    await this.privileged('chown', ['-R', `${owner.uid}:${owner.gid}`, SNAPSERVER_STATE_DIR]);
  }

  /** Copies the staged database to `tmpDir` and removes it from the staging
   * tree. Null when the archive holds none. */
  private async takeStagedDatabase(stagingDir: string, tmpDir: string): Promise<string | null> {
    const staged = `${stagingDir}${dbDir}/${path.basename(dbPath)}`;
    if (!(await this.pathExists(staged))) return null;
    await this.chownToSelf(`${stagingDir}${dbDir}`, true);
    const copy = path.join(tmpDir, path.basename(dbPath));
    await fs.copyFile(staged, copy);
    if (await this.pathExists(`${staged}-wal`)) await fs.copyFile(`${staged}-wal`, `${copy}-wal`);
    await this.privileged('rm', ['-f', staged, `${staged}-wal`, `${staged}-shm`]);
    return copy;
  }

  /** The managed units in the staged tree, noting which are gone from the host. */
  private async stagedUnits(stagingDir: string): Promise<{ name: string; missing: boolean }[]> {
    let names: string[] = [];
    try {
      names = (await fs.readdir(`${stagingDir}${SYSTEMD_DIR}`)).filter(n => MANAGED_UNIT_RE.test(n));
    } catch {
      return [];
    }
    return Promise.all(names.map(async name => ({ name, missing: !(await this.pathExists(`${SYSTEMD_DIR}/${name}`)) })));
  }

  /** A deleted unit comes back enabled and started; a running one is
   * restarted to pick up its restored settings. A stopped one stays stopped. */
  private async reviveUnits(units: { name: string; missing: boolean }[], warnings: string[]): Promise<void> {
    if (units.length === 0) return;
    await daemonReload().catch(err => warnings.push(`daemon-reload: ${err.message}`));
    for (const { name, missing } of units) {
      try {
        if (missing) await control(name, 'enable');
        if (missing || (await isActive(name))) await control(name, 'restart');
      } catch (err: any) {
        warnings.push(`${name}: ${err.message}`);
      }
    }
  }

  async deleteBackup(backupName: string): Promise<void> {
    const fullPath = resolveBackupPath(backupName);
    await this.privileged('rm', ['-f', fullPath]);
  }
}

export const backupService = new BackupService();
