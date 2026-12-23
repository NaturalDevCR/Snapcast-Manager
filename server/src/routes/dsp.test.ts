// eslint-disable-next-line @typescript-eslint/ban-ts-comment -- see services/snapclientInstances.test.ts's header
// @ts-nocheck
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'http';
import jwt from 'jsonwebtoken';
import * as path from 'path';
import * as os from 'os';

process.env.DB_PATH = path.join(os.tmpdir(), `dsp-route-test-${process.pid}-${Date.now()}.db`);
process.env.JWT_SECRET = 'test-only-fixed-secret-for-dsp-route-test-ts';

import { createDspRouter } from './dsp';
import { dspService } from '../services/dsp';
import { camillaDspService } from '../services/camilladsp';
import { DspConflictError, DspConfigRejectedError } from '../dsp/errors';
import { defaultDspSettings } from '../dsp/defaults';
import db from '../database';

const ADMIN_ID = Number(
  db
    .prepare('INSERT INTO users (username, password, role, token_version) VALUES (?, ?, ?, 0)')
    .run('admin', 'unused', 'admin').lastInsertRowid,
);
const token = jwt.sign({ id: ADMIN_ID, username: 'admin', role: 'admin', tokenVersion: 0 }, process.env.JWT_SECRET, {
  expiresIn: '1h',
});

const app = express();
app.use(express.json());
app.use('/api/dsp', createDspRouter());

let server: http.Server;
let baseUrl = '';

test.before(async () => {
  await new Promise<void>(resolve => {
    server = app.listen(0, '127.0.0.1', () => {
      baseUrl = `http://127.0.0.1:${(server.address() as any).port}`;
      resolve();
    });
  });
});

test.after(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
});

async function call(method: string, urlPath: string, body?: unknown, auth = true) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (auth) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${baseUrl}${urlPath}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json().catch(() => null) };
}

function stub(obj: any, key: string, impl: any) {
  const original = obj[key];
  obj[key] = impl;
  return () => (obj[key] = original);
}

test('every route needs a token', async () => {
  assert.equal((await call('GET', '/api/dsp/status', undefined, false)).status, 401);
  assert.equal((await call('GET', '/api/dsp/instances/x/levels', undefined, false)).status, 401);
});

test('GET /status returns the service status', async () => {
  const restore = stub(camillaDspService, 'getStatus', async () => ({ installed: true, enabledCount: 0 }));
  try {
    const r = await call('GET', '/api/dsp/status');
    assert.equal(r.status, 200);
    assert.equal(r.body.installed, true);
  } finally {
    restore();
  }
});

test('unknown instance → 404', async () => {
  const restores = [
    stub(dspService, 'get', async () => null),
    stub(dspService, 'update', async () => null),
    stub(dspService, 'getLive', async () => null),
    stub(dspService, 'setVolume', async () => false),
    stub(dspService, 'control', async () => false),
  ];
  try {
    assert.equal((await call('GET', '/api/dsp/instances/nope')).status, 404);
    assert.equal((await call('PUT', '/api/dsp/instances/nope', { enabled: false, settings: defaultDspSettings() })).status, 404);
    assert.equal((await call('GET', '/api/dsp/instances/nope/live')).status, 404);
    assert.equal((await call('POST', '/api/dsp/instances/nope/volume', { db: -3 })).status, 404);
    assert.equal((await call('POST', '/api/dsp/instances/nope/restart')).status, 404);
  } finally {
    restores.forEach(r => r());
  }
});

test('PUT /instances/:id validates settings before calling the service', async () => {
  let called = false;
  const restore = stub(dspService, 'update', async () => ((called = true), {}));
  try {
    const bad = { ...defaultDspSettings(), chunksize: 4096 };
    const r = await call('PUT', '/api/dsp/instances/x', { enabled: true, settings: bad });
    assert.equal(r.status, 400);
    assert.equal(r.body.code, 'VALIDATION_ERROR');
    assert.equal(called, false);
  } finally {
    restore();
  }
});

test('service errors map to 409 and 400', async () => {
  let err: Error = new DspConflictError('Install CamillaDSP first');
  const restore = stub(dspService, 'update', async () => {
    throw err;
  });
  try {
    const body = { enabled: true, settings: defaultDspSettings() };
    let r = await call('PUT', '/api/dsp/instances/x', body);
    assert.equal(r.status, 409);
    assert.equal(r.body.error, 'Install CamillaDSP first');
    err = new DspConfigRejectedError('unknown field');
    r = await call('PUT', '/api/dsp/instances/x', body);
    assert.equal(r.status, 400);
    assert.equal(r.body.code, 'CONFIG_REJECTED');
    assert.match(r.body.error, /unknown field/);
  } finally {
    restore();
  }
});

test('volume and mute are not taken for actions, and actions are checked', async () => {
  const seen: any[] = [];
  const restores = [
    stub(dspService, 'setVolume', async (id, db) => (seen.push(['volume', id, db]), true)),
    stub(dspService, 'setMute', async (id, m) => (seen.push(['mute', id, m]), true)),
    stub(dspService, 'control', async (id, a) => (seen.push(['control', id, a]), true)),
  ];
  try {
    assert.equal((await call('POST', '/api/dsp/instances/z/volume', { db: -6 })).status, 200);
    assert.equal((await call('POST', '/api/dsp/instances/z/mute', { mute: true })).status, 200);
    assert.equal((await call('POST', '/api/dsp/instances/z/restart')).status, 200);
    assert.equal((await call('POST', '/api/dsp/instances/z/explode')).status, 400);
    assert.equal((await call('POST', '/api/dsp/instances/z/volume', { db: 40 })).status, 400);
    assert.deepEqual(seen, [
      ['volume', 'z', -6],
      ['mute', 'z', true],
      ['control', 'z', 'restart'],
    ]);
  } finally {
    restores.forEach(r => r());
  }
});

test('POST /response returns the curve', async () => {
  const s = { ...defaultDspSettings(), eq: [{ id: 'a', enabled: true, type: 'peaking', freq: 1000, gain: 3, q: 1 }] };
  const r = await call('POST', '/api/dsp/response', { settings: s });
  assert.equal(r.status, 200);
  assert.equal(r.body.points.length, 256);
  assert.equal(r.body.autoPreampDb, -3);
});

test('POST /import/rew parses text', async () => {
  const r = await call('POST', '/api/dsp/import/rew', { text: 'Filter 1: ON PK Fc 100 Hz Gain -3 dB Q 2' });
  assert.equal(r.status, 200);
  assert.equal(r.body.bands.length, 1);
  assert.equal(r.body.bands[0].freq, 100);
});

test('presets: create, list, update, conflict, delete', async () => {
  const sound = defaultDspSettings();
  const created = await call('POST', '/api/dsp/presets', { name: 'Flat', settings: sound });
  assert.equal(created.status, 201);
  const id = created.body.preset.id;
  assert.equal('samplerate' in created.body.preset.settings, false);
  assert.equal((await call('POST', '/api/dsp/presets', { name: 'flat', settings: sound })).status, 409);
  assert.deepEqual((await call('GET', '/api/dsp/presets')).body.presets.map(p => p.name), ['Flat']);
  assert.equal((await call('PUT', `/api/dsp/presets/${id}`, { name: 'Flat 2', settings: sound })).body.preset.name, 'Flat 2');
  assert.equal((await call('PUT', '/api/dsp/presets/nope', { name: 'X', settings: sound })).status, 404);
  assert.equal((await call('DELETE', `/api/dsp/presets/${id}`)).status, 200);
  assert.equal((await call('DELETE', `/api/dsp/presets/${id}`)).status, 404);
});

test('uninstall is refused with 409 while a zone uses DSP', async () => {
  const restore = stub(camillaDspService, 'getStatus', async () => ({ enabledCount: 2 }));
  try {
    assert.equal((await call('POST', '/api/dsp/uninstall')).status, 409);
  } finally {
    restore();
  }
});

test('levels SSE streams events and stops the stream on disconnect', async () => {
  let handlers: any;
  let stopped = 0;
  const fakeStream = {
    start: h => {
      handlers = h;
    },
    stop: () => {
      stopped++;
    },
  };
  const restore = stub(dspService, 'levelStream', () => fakeStream);
  try {
    const controller = new AbortController();
    const res = await fetch(`${baseUrl}/api/dsp/instances/z/levels`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: controller.signal,
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /text\/event-stream/);
    const reader = res.body.getReader();
    handlers.onLevels({ capturePeak: [-1, -2], captureRms: [], playbackPeak: [], playbackRms: [] });
    const { value } = await reader.read();
    const text = new TextDecoder().decode(value);
    assert.match(text, /^event: levels\ndata: \{"capturePeak":\[-1,-2\]/);
    controller.abort();
    await new Promise(r => setTimeout(r, 50));
    assert.ok(stopped >= 1);
  } finally {
    restore();
  }
});

test('levels SSE answers 409 when DSP is off', async () => {
  const restore = stub(dspService, 'levelStream', () => {
    throw new DspConflictError('DSP is off for this zone');
  });
  try {
    assert.equal((await call('GET', '/api/dsp/instances/z/levels')).status, 409);
  } finally {
    restore();
  }
});

test('POST /instances/:id/preview validates the draft and passes it on; it is not read as an action', async () => {
  const seen: any[] = [];
  const restore = stub(dspService, 'preview', async (id: string, settings: any) => (seen.push([id, settings]), id === 'x'));
  try {
    const settings = defaultDspSettings();
    assert.equal((await call('POST', '/api/dsp/instances/x/preview', { settings })).status, 200);
    assert.deepEqual(seen, [['x', settings]]);
    assert.equal((await call('POST', '/api/dsp/instances/nope/preview', { settings })).status, 404);
    assert.equal((await call('POST', '/api/dsp/instances/x/preview', { settings: { eq: [] } })).status, 400);
    assert.equal(seen.length, 2);
  } finally {
    restore();
  }
});
