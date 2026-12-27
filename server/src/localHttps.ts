import { X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import https from 'node:https';
import { isIP } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { TLSSocket } from 'node:tls';
import express from 'express';
import { run } from './platform/exec';
import { logger } from './logger';

const log = logger.child({ component: 'local-https' });
const defaultPort = 3443;
const validPort = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 1024 && value <= 65535;

export function localNames() {
  // Never issue names from Host, forwarded headers or a request body.
  const names = new Set(['DNS:localhost', 'IP:127.0.0.1', 'IP:::1']);
  const host = os.hostname().toLowerCase();
  if (
    host.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) &&
    !isIP(host)
  ) {
    names.add('DNS:' + host);
    if (!host.includes('.')) names.add('DNS:' + host + '.local');
  }
  for (const addresses of Object.values(os.networkInterfaces())) {
    for (const { address } of addresses ?? []) {
      if (isIP(address)) names.add('IP:' + address);
    }
  }
  return [...names];
}

async function identity(dir: string, refresh: boolean) {
  const pem = path.join(dir, 'local.pem');
  if (fs.existsSync(pem)) {
    const data = fs.readFileSync(pem);
    const cert = new X509Certificate(data);
    // Keep trust stable across boots, even before DHCP has finished.
    const coversHost =
      !refresh ||
      localNames().every((name) =>
        name.startsWith('IP:') ? cert.checkIP(name.slice(3)) : cert.checkHost(name.slice(4)),
      );
    if (coversHost && Date.parse(cert.validTo) > Date.now()) return data;
  }
  const tmp = fs.mkdtempSync(path.join(dir, '.issue-'));
  try {
    const key = path.join(tmp, 'key.pem');
    const { stdout } = await run('openssl', [
      'req',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      '-nodes',
      '-sha256',
      '-days',
      '180',
      '-subj',
      '/CN=Snapcast Manager',
      '-addext',
      'basicConstraints=critical,CA:FALSE',
      '-addext',
      'keyUsage=critical,digitalSignature',
      '-addext',
      'extendedKeyUsage=serverAuth',
      '-addext',
      'subjectAltName=' + localNames().join(','),
      '-keyout',
      key,
    ]);
    const data = Buffer.concat([Buffer.from(stdout.trim() + '\n'), fs.readFileSync(key)]);
    const staged = path.join(tmp, 'local.pem');
    fs.writeFileSync(staged, data, { mode: 0o600 });
    fs.renameSync(staged, pem);
    return data;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// Keep keys outside the app's static files, exported data and database backups.
const storage =
  process.env.NODE_ENV === 'production'
    ? '/var/lib/snapcast-manager/https'
    : path.join(__dirname, '../.local-https');

export class LocalHttps {
  private server?: https.Server;
  private cert?: X509Certificate;
  private busy = false;
  private stopped = false;
  private port = defaultPort;
  private failed = false;
  private readonly file: string;
  constructor(
    private readonly app: express.Express,
    private readonly dir = storage,
  ) {
    this.file = path.join(dir, 'port');
  }

  status() {
    return {
      enabled: !!this.server?.listening,
      port: this.port,
      failed: this.failed,
      fingerprint: this.cert?.fingerprint256,
      expires: this.cert?.validTo,
      certificate: this.cert?.toString(),
    };
  }

  async restore() {
    this.busy = true;
    try {
      const saved = Number(fs.readFileSync(this.file, 'utf8'));
      if (!validPort(saved)) throw Error('Invalid saved HTTPS port');
      this.port = saved;
      await this.enable(saved, true);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' && !fs.existsSync(this.file)) return;
      this.failed = true;
      log.error({ err: error }, 'Cannot restore local HTTPS. HTTP remains available.');
    } finally {
      this.busy = false;
    }
  }

  private async enable(port: number, restoring = false) {
    if (!validPort(port)) throw Error('Invalid HTTPS port');
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const pem = await identity(this.dir, !restoring);
    if (this.stopped) throw Error('Shutting down');
    const cert = new X509Certificate(pem);
    const server = https.createServer(
      { cert: cert.toString(), key: pem, minVersion: 'TLSv1.2' },
      this.app,
    );
    server.setTimeout(120_000);
    try {
      server.listen(port);
      await once(server, 'listening');
      if (this.stopped) throw Error('Shutting down');
      if (!restoring) {
        fs.writeFileSync(this.file + '.tmp', String(port), { mode: 0o600 });
        fs.renameSync(this.file + '.tmp', this.file);
      }
    } catch (error) {
      server.close();
      throw error;
    }
    this.port = port;
    this.server = server;
    this.cert = cert;
    this.failed = false;
    log.info({ port, fingerprint: cert.fingerprint256 }, 'Local HTTPS enabled');
  }

  private close() {
    this.server?.close();
    this.server?.closeAllConnections();
    this.server = undefined;
    this.cert = undefined;
  }

  shutdown() {
    this.stopped = true;
    this.close();
  }

  // Mounted behind the same authentication middleware as other system settings.
  router() {
    const router = express.Router();
    router.get('/', (req, res) =>
      res.json({ ...this.status(), direct: req.socket instanceof TLSSocket }),
    );
    router.put('/', async (req, res) => {
      const { enabled, port } = req.body ?? {};
      if (typeof enabled !== 'boolean' || (enabled && !validPort(port)))
        return res.status(400).json({ error: 'Invalid HTTPS settings' });
      if (this.busy || (enabled && this.server) || req.socket instanceof TLSSocket)
        return res
          .status(409)
          .json({ error: 'Change local HTTPS from the HTTP interface or reverse proxy' });
      this.busy = true;
      try {
        if (enabled) await this.enable(port);
        else {
          fs.rmSync(this.file, { force: true });
          this.close();
          this.failed = false;
        }
        res.json({ ...this.status(), direct: false });
      } catch (error) {
        const conflict = (error as NodeJS.ErrnoException).code === 'EADDRINUSE';
        log.error({ err: error }, 'Cannot update local HTTPS');
        res
          .status(conflict ? 409 : 500)
          .json({ error: conflict ? 'HTTPS_PORT_BUSY' : 'HTTPS_FAILED' });
      } finally {
        this.busy = false;
      }
    });
    return router;
  }
}
