import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import jwt from 'jsonwebtoken';
import { once } from 'node:events';

process.env.DB_PATH = ':memory:';
process.env.JWT_SECRET = 'system-packages-route-test';

test('package updates require an explicit boolean for a clean reinstall', async (t) => {
  const { BackupScheduleService } = await import('../services/backupSchedule');
  t.mock.method(
    BackupScheduleService.prototype as unknown as { checkAndRunIfDue(): Promise<void> },
    'checkAndRunIfDue',
    async () => {},
  );
  const { default: router, backupScheduleService } = await import('./system');
  t.after(() => backupScheduleService.stop());
  const { default: db } = await import('../database');
  const id = Number(
    db
      .prepare(
        "INSERT INTO users (username, password, role, token_version) VALUES ('admin', 'unused', 'admin', 0)",
      )
      .run().lastInsertRowid,
  );
  const token = jwt.sign(
    { id, username: 'admin', role: 'admin', tokenVersion: 0 },
    process.env.JWT_SECRET!,
  );
  const { systemService } = await import('../services/system');
  const updates = t.mock.method(systemService, 'updatePackage', async () => 'ok');
  const app = express();
  app.use(express.json(), router);
  const server = app.listen(0, '127.0.0.1');
  t.after(() => {
    server.close();
  });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const send = (body?: unknown) =>
    fetch(`http://127.0.0.1:${address.port}/update/snapclient`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  for (const clean of ['false', 1, null]) {
    assert.equal((await send({ clean })).status, 400);
  }
  assert.equal(updates.mock.callCount(), 0);
  for (const clean of [undefined, false, true]) {
    assert.equal((await send({ clean })).status, 202);
    assert.deepEqual(updates.mock.calls[updates.mock.callCount() - 1]?.arguments, [
      'snapclient',
      clean === true,
    ]);
  }
});
