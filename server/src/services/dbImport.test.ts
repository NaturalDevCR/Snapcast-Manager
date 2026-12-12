import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import Database from 'better-sqlite3';
import { importDatabase } from './dbImport';

const SCHEMA = `
  CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY);
  CREATE TABLE snapclient_instances (id TEXT PRIMARY KEY, name TEXT NOT NULL);
`;

function makeDb(dir: string, file: string, extra = ''): Database.Database {
  const db = new Database(path.join(dir, file));
  db.pragma('journal_mode = WAL');
  db.exec(SCHEMA + extra);
  return db;
}

test('importDatabase() replaces the rows of an open database with the backup rows', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dbimport-'));
  const backup = makeDb(dir, 'backup.db');
  backup.exec("INSERT INTO snapclient_instances VALUES ('a', 'Lobby'), ('b', 'Patio'); INSERT INTO schema_migrations VALUES (1)");
  backup.close();
  const live = makeDb(dir, 'live.db', 'ALTER TABLE snapclient_instances ADD COLUMN notes TEXT NOT NULL DEFAULT \'\';');
  live.exec("INSERT INTO snapclient_instances (id, name) VALUES ('z', 'Stale'); INSERT INTO schema_migrations VALUES (1), (2)");

  importDatabase(live, path.join(dir, 'backup.db'));

  assert.deepEqual(live.prepare('SELECT id, name, notes FROM snapclient_instances ORDER BY id').all(), [
    { id: 'a', name: 'Lobby', notes: '' },
    { id: 'b', name: 'Patio', notes: '' },
  ]);
  // The running code's own migration bookkeeping is never rolled back.
  assert.equal((live.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get() as any).n, 2);
  live.close();
});

test('importDatabase() leaves the live database untouched when the backup is not a database', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dbimport-'));
  fs.writeFileSync(path.join(dir, 'broken.db'), 'not sqlite at all, just text '.repeat(100));
  const live = makeDb(dir, 'live.db');
  live.exec("INSERT INTO snapclient_instances VALUES ('z', 'Keep')");

  assert.throws(() => importDatabase(live, path.join(dir, 'broken.db')));
  assert.equal((live.prepare('SELECT COUNT(*) AS n FROM snapclient_instances').get() as any).n, 1);
  live.close();
});
