// eslint-disable-next-line @typescript-eslint/ban-ts-comment -- same ts-node parameter-type bug as services/snapclientInstances.test.ts
// @ts-nocheck
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'http';
import jwt from 'jsonwebtoken';
import * as path from 'path';
import * as os from 'os';

process.env.DB_PATH = path.join(os.tmpdir(), `snapclient-routes-test-${process.pid}-${Date.now()}.db`);
process.env.JWT_SECRET = 'test-only-fixed-secret-for-snapclient-routes';

import router from './snapclientInstances';
import db from '../database';
import { snapclientInstanceService, OutputSelectionError, ToneError } from '../services/snapclientInstances';

const ADMIN_ID = Number(
  db.prepare('INSERT INTO users (username, password, role, token_version) VALUES (?, ?, ?, 0)').run('admin', 'x', 'admin').lastInsertRowid,
);
const token = jwt.sign({ id: ADMIN_ID, username: 'admin', role: 'admin', tokenVersion: 0 }, process.env.JWT_SECRET!, { expiresIn: '1h' });

const app = express();
app.use(express.json());
app.use('/api/snapclient-instances', router);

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

async function call(method: string, urlPath: string, body?: unknown) {
  const res = await fetch(`${baseUrl}/api/snapclient-instances${urlPath}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

function stub(key: string, impl: (...args: any[]) => any): () => void {
  const original = (snapclientInstanceService as any)[key];
  (snapclientInstanceService as any)[key] = impl;
  return () => {
    (snapclientInstanceService as any)[key] = original;
  };
}

test('GET /outputs lists physical outputs and USB audio devices without a card', async () => {
  const restore = stub('listOutputs', async () => [{ path: 'p', port: 'USB 1.2', pcm: 'hw:1,0', inUseBy: null }]);
  const restoreSilent = stub('listSilentUsbAudio', async () => [{ port: 'USB 1.3', product: 'Adapter', reason: 'no-plug' }]);
  try {
    const r = await call('GET', '/outputs');
    assert.equal(r.status, 200);
    assert.equal(r.body.outputs[0].port, 'USB 1.2');
    assert.deepEqual(r.body.silentUsbAudio, [{ port: 'USB 1.3', product: 'Adapter', reason: 'no-plug' }]);
  } finally {
    restore();
    restoreSilent();
  }
});

test('POST /outputs/tone is not swallowed by /:id/:action and returns the PCM', async () => {
  const restore = stub('testOutputTone', async (p: string, d: number) => ({ pcm: `hw:2,${d}`, p }));
  try {
    const r = await call('POST', '/outputs/tone', { outputPath: 'pci-0000:00:14.0-usb-0:1.2:1.0', outputDev: 0 });
    assert.equal(r.status, 200);
    assert.equal(r.body.pcm, 'hw:2,0');
  } finally {
    restore();
  }
});

test('POST /outputs/tone validates the body', async () => {
  const r = await call('POST', '/outputs/tone', { outputPath: '', outputDev: -1 });
  assert.equal(r.status, 400);
});

test('POST /outputs/tone maps ToneError to 409 with the PCM', async () => {
  const restore = stub('testOutputTone', async () => {
    throw new ToneError('Device or resource busy. Stop the instance that uses this output to test it.', 'hw:1,0');
  });
  try {
    const r = await call('POST', '/outputs/tone', { outputPath: 'x', outputDev: 0 });
    assert.equal(r.status, 409);
    assert.match(r.body.error, /busy/);
    assert.equal(r.body.pcm, 'hw:1,0');
  } finally {
    restore();
  }
});

test('POST /:id/tone: 200, 404 and 409', async () => {
  let restore = stub('testInstanceTone', async (id: string) => (id === 'known' ? { pcm: 'hw:3,0' } : null));
  try {
    assert.deepEqual((await call('POST', '/known/tone')).body, { pcm: 'hw:3,0' });
    assert.equal((await call('POST', '/unknown/tone')).status, 404);
  } finally {
    restore();
  }
  restore = stub('testInstanceTone', async () => {
    throw new ToneError('USB 1.2: output port x is not connected');
  });
  try {
    const r = await call('POST', '/known/tone');
    assert.equal(r.status, 409);
    assert.match(r.body.error, /not connected/);
  } finally {
    restore();
  }
});

test('POST / accepts a physical output and maps OutputSelectionError to 400', async () => {
  let received: any = null;
  let restore = stub('createInstance', async (data: any) => {
    received = data;
    return { id: 'new', ...data };
  });
  try {
    const r = await call('POST', '/', { name: 'Spa 1', outputPath: 'pci-0000:00:1f.3', outputDev: 0, confirmedTone: true });
    assert.equal(r.status, 200);
    assert.deepEqual(
      { host: received.host, port: received.port, outputPath: received.outputPath, outputDev: received.outputDev, confirmedTone: received.confirmedTone },
      { host: '127.0.0.1', port: 1704, outputPath: 'pci-0000:00:1f.3', outputDev: 0, confirmedTone: true },
    );
  } finally {
    restore();
  }
  restore = stub('createInstance', async () => {
    throw new OutputSelectionError('Play the test tone on the new output and confirm you heard it before saving.');
  });
  try {
    const r = await call('POST', '/', { name: 'Spa 1', outputPath: 'pci-0000:00:1f.3', outputDev: 0 });
    assert.equal(r.status, 400);
    assert.match(r.body.error, /test tone/);
  } finally {
    restore();
  }
});

test('POST / still accepts a legacy soundcard and rejects a body with no output', async () => {
  const restore = stub('createInstance', async (data: any) => ({ id: 'new', ...data }));
  try {
    assert.equal((await call('POST', '/', { name: 'Old', soundcard: 'hw:CARD=A,DEV=0' })).status, 200);
    assert.equal((await call('POST', '/', { name: 'Nothing' })).status, 400);
    assert.equal((await call('POST', '/', { name: 'Half', outputPath: 'pci-0000:00:1f.3' })).status, 400);
  } finally {
    restore();
  }
});

test('PUT /:id maps OutputSelectionError to 400', async () => {
  const restore = stub('updateInstance', async () => {
    throw new OutputSelectionError('Output USB 1.2 is already used by Spa 2.');
  });
  try {
    const r = await call('PUT', '/abc', { outputPath: 'x', outputDev: 0, confirmedTone: true });
    assert.equal(r.status, 400);
    assert.match(r.body.error, /already used/);
  } finally {
    restore();
  }
});

test('GET /diagnostics returns the zones', async () => {
  const restore = stub('diagnoseZones', async () => [{ id: 'z1', name: 'Spa', state: 'idle', warnings: [] }]);
  try {
    const r = await call('GET', '/diagnostics');
    assert.equal(r.status, 200);
    assert.equal(r.body.zones[0].state, 'idle');
  } finally {
    restore();
  }
});
