// What a backup holds -- snapserver's zones and this app's snapclient
// instances -- and restoring the zones on their own.

import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import { control, isActive } from '../platform/systemd';
import { ExecError } from '../platform/exec';
import { dbPath } from '../database';
import {
  backupService,
  resolveBackupPath,
  restoreLock,
  BACKUP_DIR,
  SNAPSERVER_UNIT,
  SNAPSERVER_STATE_DIR,
} from './backup';

/** Copies of server.json taken before it is overwritten. */
const UNDO_DIR = `${BACKUP_DIR}/state-undo`;

export interface ZoneClient {
  id: string;
  name: string;
  ip: string;
  volume: number | null;
  muted: boolean;
}

/** A snapserver group and its clients. */
export interface Zone {
  id: string;
  name: string;
  stream: string;
  muted: boolean;
  clients: ZoneClient[];
}

export interface BackupState {
  /** Null when the archive has no readable server.json. */
  zones: Zone[] | null;
  /** Null when the archive has no readable database. */
  instances: string[] | null;
}

/** Reads groups as server.json (`Groups`) and `Server.GetStatus` shape them. */
export function parseZones(groups: unknown): Zone[] {
  if (!Array.isArray(groups)) return [];
  return groups.map((g: any) => ({
    id: String(g?.id ?? ''),
    name: String(g?.name ?? ''),
    stream: String(g?.stream_id ?? ''),
    muted: Boolean(g?.muted),
    clients: (Array.isArray(g?.clients) ? g.clients : []).map((c: any) => ({
      id: String(c?.id ?? ''),
      name: String(c?.config?.name || c?.host?.name || c?.id || ''),
      ip: String(c?.host?.ip ?? '').replace(/^::ffff:/, ''),
      volume: typeof c?.config?.volume?.percent === 'number' ? c.config.volume.percent : null,
      muted: Boolean(c?.config?.volume?.muted),
    })),
  }));
}

export class BackupStateService {
  private cache = new Map<string, BackupState>();

  /** Cached by size and mtime: listing the history opens every archive. */
  async read(name: string): Promise<BackupState> {
    const fullPath = resolveBackupPath(name);
    const stat = await fs.stat(fullPath);
    const key = `${name}:${stat.size}:${stat.mtime.getTime()}`;
    const cached = this.cache.get(key);
    if (cached) return cached;

    const state = await this.withExtracted(fullPath, ['*var/lib/snapserver/*server.json', '*snapmanager.db*'], async dir => {
      const json = await this.findServerJson(dir);
      return {
        zones: json ? await this.readZones(json) : null,
        instances: await this.readInstances(dir),
      };
    });
    this.cache.set(key, state);
    return state;
  }

  /** Puts back only snapserver's server.json: zones, names and volumes. */
  async restoreZones(name: string): Promise<{ zones: number; snapserverRestarted: boolean }> {
    const fullPath = resolveBackupPath(name);
    return restoreLock.withLock('restore', () =>
      this.withExtracted(fullPath, ['*var/lib/snapserver/*server.json'], async dir => {
        const source = await this.findServerJson(dir);
        const zones = source ? await this.readZones(source) : null;
        if (!source || !zones) throw new Error('This backup holds no readable snapserver state (server.json)');
        const target = `/${path.relative(dir, source)}`;

        // snapserver writes server.json on shutdown, so stop it first.
        const wasActive = await isActive(SNAPSERVER_UNIT);
        if (wasActive) await control(SNAPSERVER_UNIT, 'stop');
        try {
          await this.saveUndoCopy(target);
          await backupService.privileged('mkdir', ['-p', path.dirname(target)]);
          await backupService.privileged('cp', ['-T', source, target]);
          await backupService.restoreStateOwnership();
        } finally {
          if (wasActive) await control(SNAPSERVER_UNIT, 'start');
        }
        return { zones: zones.length, snapserverRestarted: wasActive };
      }),
    );
  }

  private async saveUndoCopy(target: string): Promise<void> {
    const copy = `${UNDO_DIR}/server-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
    await backupService.privileged('mkdir', ['-p', UNDO_DIR]);
    try {
      await backupService.privileged('cp', ['-T', target, copy]);
    } catch (err: any) {
      // Nothing to save when the state file is already gone.
      if (!/No such file/i.test(err?.stderr ?? '')) throw err;
    }
  }

  /** Extracts the matching members into a private directory, hands it to
   * `use`, and removes it. */
  private async withExtracted<T>(fullPath: string, patterns: string[], use: (dir: string) => Promise<T>): Promise<T> {
    const dir = `${BACKUP_DIR}/.state-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    await backupService.privileged('mkdir', ['-p', dir]);
    try {
      for (const pattern of patterns) {
        try {
          await backupService.privileged('tar', ['-xzf', fullPath, '-C', dir, '--wildcards', pattern]);
        } catch (err) {
          // tar fails when a pattern matches nothing; anything else is real.
          if (!(err instanceof ExecError && /Not found in archive/.test(err.stderr))) throw err;
        }
      }
      // tar as root keeps the archived owners and modes (0750 for snapserver's).
      await backupService.chownToSelf(dir, true);
      return await use(dir);
    } finally {
      await backupService.privileged('rm', ['-rf', dir]).catch(() => {});
    }
  }

  /** The newest server.json: snapserver keeps it directly in its state
   * directory or under `.config/snapserver`, depending on how it was started. */
  private async findServerJson(dir: string): Promise<string | null> {
    const stateDir = `${dir}${SNAPSERVER_STATE_DIR}`;
    let newest: { file: string; mtime: number } | null = null;
    for (const file of [`${stateDir}/server.json`, `${stateDir}/.config/snapserver/server.json`]) {
      const stat = await fs.stat(file).catch(() => null);
      if (stat && (!newest || stat.mtime.getTime() > newest.mtime)) newest = { file, mtime: stat.mtime.getTime() };
    }
    return newest?.file ?? null;
  }

  private async readZones(file: string): Promise<Zone[] | null> {
    try {
      return parseZones(JSON.parse(await fs.readFile(file, 'utf-8')).Groups);
    } catch {
      return null;
    }
  }

  private async readInstances(dir: string): Promise<string[] | null> {
    const name = path.basename(dbPath);
    const found = (await fs.readdir(dir, { recursive: true }).catch(() => [] as string[]))
      .map(String)
      .find(entry => path.basename(entry) === name);
    if (!found) return null;
    // Opened from a copy: reading a WAL database writes next to it.
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'snapmanager-state-'));
    try {
      const copy = path.join(tmp, name);
      await fs.copyFile(path.join(dir, found), copy);
      await fs.copyFile(path.join(dir, `${found}-wal`), `${copy}-wal`).catch(() => {});
      const db = new Database(copy);
      try {
        return (db.prepare('SELECT name FROM snapclient_instances ORDER BY created_at').all() as { name: string }[])
          .map(row => row.name);
      } finally {
        db.close();
      }
    } catch {
      return null;
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  }
}

export const backupStateService = new BackupStateService();
