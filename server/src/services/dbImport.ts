import type Database from 'better-sqlite3';

/** Bookkeeping of the running process, not the user's configuration: schema
 * version, background jobs (one may be doing this restore) and login limits. */
const SKIPPED_TABLES = new Set(['schema_migrations', 'jobs', 'login_attempts']);

const quote = (name: string) => `"${name.replace(/"/g, '""')}"`;

/**
 * Replaces the rows of the open `live` database with those of the database at
 * `backupPath`. Overwriting the file of an open WAL database leaves the old
 * `-wal`/`-shm` to be replayed over it, so a restore goes through SQLite.
 * Only columns present on both sides are copied, so a backup from an older
 * version gets the column defaults.
 */
export function importDatabase(live: Database.Database, backupPath: string): void {
  live.prepare('ATTACH DATABASE ? AS backup').run(backupPath);
  const foreignKeys = live.pragma('foreign_keys', { simple: true });
  try {
    live.pragma('foreign_keys = OFF');
    const tables = live
      .prepare("SELECT name FROM backup.sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all() as { name: string }[];
    const columns = (schema: string, table: string) =>
      (live.prepare('SELECT name FROM pragma_table_info(?, ?)').all(table, schema) as { name: string }[]).map(c => c.name);

    live.transaction(() => {
      for (const { name } of tables) {
        if (SKIPPED_TABLES.has(name)) continue;
        const present = new Set(columns('main', name));
        const shared = columns('backup', name).filter(c => present.has(c)).map(quote).join(', ');
        if (!shared) continue;
        live.prepare(`DELETE FROM main.${quote(name)}`).run();
        live.prepare(`INSERT INTO main.${quote(name)} (${shared}) SELECT ${shared} FROM backup.${quote(name)}`).run();
      }
    })();
  } finally {
    live.pragma(`foreign_keys = ${foreignKeys ? 'ON' : 'OFF'}`);
    live.exec('DETACH DATABASE backup');
  }
}
