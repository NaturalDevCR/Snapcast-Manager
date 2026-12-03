// eslint-disable-next-line @typescript-eslint/ban-ts-comment -- same ts-node parameter-type bug as snapclientInstances.test.ts
// @ts-nocheck
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'http';
import jwt from 'jsonwebtoken';
import * as path from 'path';
import * as os from 'os';

process.env.DB_PATH = path.join(os.tmpdir(), `alsa-mixer-routes-test-${process.pid}-${Date.now()}.db`);
process.env.JWT_SECRET = 'test-only-fixed-secret-for-alsa-mixer-routes';

import router from './alsaMixer';
import db from '../database';
import { alsaMixerService, MixerError } from '../services/alsaMixer';

const ADMIN_ID = Number(
  db.prepare('INSERT INTO users (username, password, role, token_version) VALUES (?, ?, ?, 0)').run('admin', 'x', 'admin').lastInsertRowid,
);
const token = jwt.sign({ id: ADMIN_ID, username: 'admin', role: 'admin', tokenVersion: 0 }, process.env.JWT_SECRET!, { expiresIn: '1h' });

const app = express();
app.use(express.json());
app.use('/api/alsa-mixer', router);

let server: http.Server;
let baseUrl = '';
test.before(async () => {
  await new Promise<void>(resolve => {
    server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
      resolve();
    });
  });
});
test.after(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
});

async function call(method: string, urlPath: string, body?: unknown, auth = true) {
  const res = await fetch(`${baseUrl}/api/alsa-mixer${urlPath}`, {
    method,
    headers: { ...(auth ? { Authorization: `Bearer ${token}` } : {}), 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

function stub(key: string, impl: (...args: any[]) => any): () => void {
  const original = (alsaMixerService as any)[key];
  (alsaMixerService as any)[key] = impl;
  return () => {
    (alsaMixerService as any)[key] = original;
  };
}

const MASTER = { name: 'Master', index: 0, volume: null, switch: { channels: [{ name: 'Mono', on: true }] }, enumeration: null };

test('requires a token', async () => {
  const r = await call('GET', '/cards', undefined, false);
  assert.equal(r.status, 401);
});

test('GET /cards lists cards', async () => {
  const restore = stub('listCards', async () => [{ number: 0, id: 'PCH', name: 'HDA Intel PCH', port: 'PCI 00:0e.0' }]);
  try {
    const r = await call('GET', '/cards');
    assert.equal(r.status, 200);
    assert.equal(r.body.cards[0].id, 'PCH');
  } finally {
    restore();
  }
});

test('GET /cards/:cardId/controls returns controls and maps MixerError', async () => {
  const restore = stub('getControls', async (id: string) => {
    if (id === 'NOPE') throw new MixerError('Card NOPE not found', 404);
    return [MASTER];
  });
  try {
    const ok = await call('GET', '/cards/PCH/controls');
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.body.controls, [MASTER]);
    const missing = await call('GET', '/cards/NOPE/controls');
    assert.equal(missing.status, 404);
    assert.match(missing.body.error, /not found/);
  } finally {
    restore();
  }
});

test('PUT /cards/:cardId/controls passes exactly one change', async () => {
  const seen: unknown[] = [];
  const restore = stub('setControl', async (id: string, change: unknown) => {
    seen.push([id, change]);
    return MASTER;
  });
  try {
    for (const change of [
      { name: 'Master', index: 0, percent: 80 },
      { name: 'Headphone', index: 0, percents: [80, 40] },
      { name: 'Master', index: 0, on: false },
      { name: 'Auto-Mute Mode', index: 0, item: 'Disabled' },
    ]) {
      const r = await call('PUT', '/cards/PCH/controls', change);
      assert.equal(r.status, 200, JSON.stringify(change));
      assert.deepEqual(r.body.control, MASTER);
    }
    assert.deepEqual(seen.map((s: any) => s[1]), [
      { name: 'Master', index: 0, percent: 80 },
      { name: 'Headphone', index: 0, percents: [80, 40] },
      { name: 'Master', index: 0, on: false },
      { name: 'Auto-Mute Mode', index: 0, item: 'Disabled' },
    ]);
  } finally {
    restore();
  }
});

test('PUT /cards/:cardId/controls rejects bad bodies before the service', async () => {
  let called = false;
  const restore = stub('setControl', async () => {
    called = true;
    return MASTER;
  });
  try {
    for (const body of [
      {},
      { name: 'Master', index: 0 },
      { name: 'Master', index: 0, percent: 80, on: true },
      { name: 'Master', index: -1, percent: 80 },
      { name: '', index: 0, percent: 80 },
      { name: 'Master', index: 0, percent: 101 },
      { name: 'Master', index: 0, percent: 50.5 },
      { name: 'Master', index: 0, percents: [] },
    ]) {
      const r = await call('PUT', '/cards/PCH/controls', body);
      assert.equal(r.status, 400, JSON.stringify(body));
    }
    assert.equal(called, false);
  } finally {
    restore();
  }
});
