import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';

process.env.DB_PATH = path.join(mkdtempSync(path.join(os.tmpdir(), 'snapcast-routes-')), 'test.db');
const JWT_SECRET = (process.env.JWT_SECRET = 'test-only-secret-for-snapcast-routes');

import express from 'express';
import jwt from 'jsonwebtoken';
import db from '../database';
import router from './snapcast';

const userId = db
  .prepare("INSERT INTO users (username, password, role) VALUES ('snapcast-routes', 'x', 'admin')")
  .run().lastInsertRowid;
const token = jwt.sign({ id: userId, username: 'snapcast-routes', role: 'admin', tokenVersion: 0 }, JWT_SECRET);

const client = (id: string, connected = true) => ({ id, connected, config: { name: '', latency: 0, volume: { percent: 50, muted: false } } });
const groups = [
  { id: 'g1', stream_id: 'One', muted: false, name: '', clients: [client('spk'), client('spk#2')] },
  { id: 'g2', stream_id: 'Two', muted: false, name: '', clients: [client('kitchen')] },
  { id: 'g3', stream_id: 'Two', muted: false, name: '', clients: [client('attic', false)] },
];

const realFetch = globalThis.fetch;
let server: Server;
let writes: { method: string; params: any }[];

/** Answers as snapserver does, and lets the test's own requests through. */
beforeEach(async () => {
  writes = [];
  globalThis.fetch = (async (url: any, init: any) => {
    if (!String(url).includes(':1780/')) return realFetch(url, init);
    const { method, params } = JSON.parse(init.body);
    if (method !== 'Server.GetStatus') writes.push({ method, params });
    return new Response(JSON.stringify({ result: method === 'Server.GetStatus' ? { server: { groups, streams: [] } } : params }));
  }) as typeof fetch;
  const app = express();
  app.use(express.json());
  app.use('/', router);
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
});

afterEach(async () => {
  globalThis.fetch = realFetch;
  await new Promise(resolve => server.close(resolve));
});

async function send(method: string, url: string, body?: unknown): Promise<number> {
  const res = await fetch(`http://127.0.0.1:${(server.address() as any).port}${url}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  await res.text();
  return res.status;
}

test('an id with "#" reaches snapserver whole', async () => {
  assert.equal(await send('POST', '/client/spk%232/latency', { latency: 120 }), 200);
  assert.deepEqual(writes, [{ method: 'Client.SetLatency', params: { id: 'spk#2', latency: 120 } }]);
});

test('bad values are refused before snapserver sees them', async () => {
  assert.equal(await send('POST', '/client/spk/latency', { latency: 1.5 }), 400);
  assert.equal(await send('POST', '/client/spk/latency', {}), 400);
  assert.equal(await send('POST', '/client/spk/volume', { volume: { percent: 101, muted: false } }), 400);
  assert.equal(await send('POST', '/client/spk/volume', {}), 400);
  assert.equal(await send('POST', '/group/g1/muted', { muted: 'yes' }), 400);
  assert.equal(await send('POST', '/group/g1/stream', {}), 400);
  assert.deepEqual(writes, []);
});

test('moving a client adds it to the other group and keeps who is there', async () => {
  assert.equal(await send('POST', '/client/spk%232/group', { group_id: 'g2' }), 200);
  assert.deepEqual(writes, [{ method: 'Group.SetClients', params: { id: 'g2', clients: ['kitchen', 'spk#2'] } }]);
});

test('separating a client leaves the rest of its group together', async () => {
  assert.equal(await send('POST', '/client/spk%232/group', { group_id: null }), 200);
  assert.deepEqual(writes, [{ method: 'Group.SetClients', params: { id: 'g1', clients: ['spk'] } }]);
});

test('a client that is already where it was sent is left alone', async () => {
  assert.equal(await send('POST', '/client/spk/group', { group_id: 'g1' }), 200);
  assert.equal(await send('POST', '/client/kitchen/group', { group_id: null }), 200);
  assert.deepEqual(writes, []);
});

test('moving to or from something unknown is a 404', async () => {
  assert.equal(await send('POST', '/client/spk/group', { group_id: 'gone' }), 404);
  assert.equal(await send('POST', '/client/gone/group', { group_id: 'g1' }), 404);
});

test('only a disconnected client can be forgotten', async () => {
  assert.equal(await send('DELETE', '/client/spk'), 409);
  assert.equal(await send('DELETE', '/client/gone'), 404);
  assert.deepEqual(writes, []);
  assert.equal(await send('DELETE', '/client/attic'), 200);
  assert.deepEqual(writes, [{ method: 'Server.DeleteClient', params: { id: 'attic' } }]);
});
