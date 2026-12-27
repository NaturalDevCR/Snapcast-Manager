import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { X509Certificate } from 'node:crypto';
import fs from 'node:fs';
import { createServer } from 'node:net';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { LocalHttps, localNames } from './localHttps';

async function fixture(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'local-https-test-'));
  const app = express();
  const tls = new LocalHttps(app, dir);
  app.use(express.json());
  app.use('/settings', tls.router());
  const server = app.listen(0);
  await once(server, 'listening');
  t.after(() => {
    tls.shutdown();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const url = 'http://127.0.0.1:' + address.port + '/settings';
  const change = (enabled: boolean, port?: unknown) =>
    fetch(url, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled, port }),
    });
  return { tls, dir, app, url, change, httpPort: address.port };
}

async function freePort() {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const addr = probe.address();
  assert.ok(addr && typeof addr === 'object');
  probe.close();
  return addr.port;
}

function secureRequest(port: number, ca: string, method = 'GET') {
  return new Promise<{ status?: number; body: string }>((resolve, reject) => {
    const req = https.request(
      {
        host: '127.0.0.1',
        port,
        path: '/settings',
        method,
        ca,
        agent: false,
        headers: { 'Content-Type': 'application/json' },
      },
      (res) => {
        let body = '';
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => resolve({ status: res.statusCode, body }));
      },
    );
    req.on('error', reject);
    req.end(method === 'PUT' ? JSON.stringify({ enabled: false }) : undefined);
  });
}

test('local HTTPS is opt-in and rejects invalid or occupied ports without affecting HTTP', async (t) => {
  const { tls, dir, httpPort, url, change } = await fixture(t);
  await tls.restore();
  assert.equal(tls.status().enabled, false);
  assert.equal(tls.status().failed, false);
  for (const port of [443, 0, -1, 65536, 3443.5, '3001', undefined]) {
    assert.equal((await change(true, port)).status, 400);
  }
  assert.deepEqual(fs.readdirSync(dir), []);
  assert.equal((await change(true, httpPort)).status, 409);
  assert.equal(fs.existsSync(path.join(dir, 'port')), false);
  assert.equal((await fetch(url)).status, 200);
});

test('verified TLS serves the same app, exposes only a public certificate and survives a restart', async (t) => {
  const { tls, dir, app, change, url } = await fixture(t);
  const port = await freePort();
  const response = await change(true, port);
  assert.equal(response.status, 200);
  const json = await response.text();
  assert.ok(!json.includes('PRIVATE KEY'));
  const { certificate, fingerprint } = JSON.parse(json);
  const cert = new X509Certificate(certificate);
  assert.equal(cert.fingerprint256, fingerprint);
  assert.equal(cert.ca, false);
  assert.equal(fs.statSync(path.join(dir, 'local.pem')).mode & 0o777, 0o600);
  for (const n of localNames()) {
    assert.ok(n.startsWith('IP:') ? cert.checkIP(n.slice(3)) : cert.checkHost(n.slice(4)));
  }
  assert.equal((await fetch(url)).status, 200);
  const result = await secureRequest(port, certificate);
  assert.equal(result.status, 200);
  assert.equal(JSON.parse(result.body).direct, true);
  assert.equal((await secureRequest(port, certificate, 'PUT')).status, 409);
  assert.equal((await change(true, port)).status, 409);
  tls.shutdown();
  const restored = new LocalHttps(app, dir);
  t.after(() => restored.shutdown());
  await restored.restore();
  assert.equal(restored.status().enabled, true);
  assert.equal(restored.status().fingerprint, fingerprint);
  assert.equal((await secureRequest(port, certificate)).status, 200);
});

test('disable closes HTTPS and clears startup preference while preserving HTTP', async (t) => {
  const { tls, change, url } = await fixture(t);
  const port = await freePort();
  assert.equal((await change(true, port)).status, 200);
  const { certificate } = tls.status();
  assert.equal((await change(false)).status, 200);
  await tls.restore();
  assert.equal(tls.status().enabled, false);
  await assert.rejects(secureRequest(port, certificate!), { code: 'ECONNREFUSED' });
  assert.equal((await fetch(url)).status, 200);
});

test('an occupied saved port can be cleared over HTTP', async (t) => {
  const { tls, dir, httpPort, change } = await fixture(t);
  fs.writeFileSync(path.join(dir, 'port'), String(httpPort));
  await tls.restore();
  assert.equal(tls.status().failed, true);
  assert.equal((await change(false)).status, 200);
  assert.equal(tls.status().failed, false);
});
