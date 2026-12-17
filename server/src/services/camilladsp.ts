// Installs, updates and removes the CamillaDSP binary, and sets up the ALSA
// loopback module the DSP stage needs. Per-instance DSP lives in
// services/dsp.ts.
//
// The binary comes from CamillaDSP's GitHub releases. Only 4.x releases are
// used: services/dsp.ts generates v4 configs. When GitHub publishes a
// SHA-256 digest for the asset, the download is checked against it.

import { createHash } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import db from '../database';
import { logger } from '../logger';
import { run, needsSudo, ExecError, type RunOptions } from '../platform/exec';
import { installPrivilegedFile } from '../platform/files';
import { jobService } from './jobs';
import { DspConflictError } from '../dsp/errors';
import { DSP_MAX_SUBDEVICES } from '../dsp/defaults';
import type { DspStatus } from '@shared/dsp';

const log = logger.child({ component: 'camilladsp' });

const GITHUB_RELEASES_URL = 'https://api.github.com/repos/HEnquist/camilladsp/releases?per_page=30';
const FETCH_TIMEOUT_MS = 10_000;
const RELEASE_CACHE_MS = 60 * 60 * 1000;
const SUPPORTED_MAJOR = 4;

export interface CamillaPaths {
  binary: string;
  procCards: string;
  modulesLoadFile: string;
  modprobeDir: string;
  modprobeFile: string;
}

export const DEFAULT_CAMILLA_PATHS: CamillaPaths = {
  binary: '/usr/local/bin/camilladsp',
  procCards: '/proc/asound/cards',
  modulesLoadFile: '/etc/modules-load.d/snapcast-manager-aloop.conf',
  modprobeDir: '/etc/modprobe.d',
  modprobeFile: '/etc/modprobe.d/snapcast-manager-aloop.conf',
};

export interface CamillaRelease {
  tag: string;
  version: string;
  assets: { name: string; url: string; digest: string | null }[];
}

/** Release asset for this machine, or null when CamillaDSP has no Linux build for it. */
export function camillaAssetName(arch: string, armVersion?: string | number): string | null {
  switch (arch) {
    case 'x64':
      return 'camilladsp-linux-amd64.tar.gz';
    case 'arm64':
      return 'camilladsp-linux-aarch64.tar.gz';
    case 'arm':
      return String(armVersion) === '6' ? 'camilladsp-linux-armv6.tar.gz' : 'camilladsp-linux-armv7.tar.gz';
    default:
      return null;
  }
}

function hostAssetName(): string | null {
  const vars = (process.config?.variables ?? {}) as Record<string, unknown>;
  return camillaAssetName(process.arch, vars.arm_version as string | undefined);
}

function parseSemver(text: string): [number, number, number] | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(text.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function compareSemver(a: [number, number, number], b: [number, number, number]): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

/** Newest published, non-prerelease 4.x release from the GitHub API list. */
export function selectV4Release(releases: unknown): CamillaRelease | null {
  if (!Array.isArray(releases)) return null;
  let best: { semver: [number, number, number]; release: CamillaRelease } | null = null;
  for (const r of releases) {
    if (!r || r.draft || r.prerelease || typeof r.tag_name !== 'string') continue;
    const semver = parseSemver(r.tag_name);
    if (!semver || semver[0] !== SUPPORTED_MAJOR) continue;
    if (best && compareSemver(semver, best.semver) <= 0) continue;
    type GithubAsset = { name: string; browser_download_url: string; digest?: unknown };
    const assets = (Array.isArray(r.assets) ? (r.assets as unknown[]) : [])
      .filter((a): a is GithubAsset => {
        const asset = a as Partial<GithubAsset> | null;
        return typeof asset?.name === 'string' && typeof asset?.browser_download_url === 'string';
      })
      .map(a => ({ name: a.name, url: a.browser_download_url, digest: typeof a.digest === 'string' ? a.digest : null }));
    best = { semver, release: { tag: r.tag_name, version: semver.join('.'), assets } };
  }
  return best?.release ?? null;
}

/** "CamillaDSP 4.1.3" → "4.1.3". */
export function parseCamillaVersion(stdout: string): string | null {
  const m = /(\d+\.\d+\.\d+)/.exec(stdout);
  return m ? m[1] : null;
}

/** CamillaDSP's error output as one short line, for showing a rejected config. */
export function firstErrorLine(stdout: string, stderr: string): string {
  const lines = `${stderr}\n${stdout}`
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(Boolean);
  const start = lines.findIndex(l => /error|invalid|unknown|missing|expected/i.test(l));
  const text = (start === -1 ? lines : lines.slice(start)).join(' ');
  return text ? text.slice(0, 300) : 'CamillaDSP rejected the configuration';
}

async function sha256File(file: string): Promise<string> {
  const hash = createHash('sha256');
  await new Promise<void>((resolve, reject) => {
    fs.createReadStream(file).on('data', chunk => hash.update(chunk)).on('end', resolve).on('error', reject);
  });
  return hash.digest('hex');
}

async function findFile(dir: string, name: string, depth = 3): Promise<string | null> {
  const entries = await fs.promises.readdir(dir, { withFileTypes: true });
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isFile() && e.name === name) return full;
  }
  if (depth <= 0) return null;
  for (const e of entries) {
    if (e.isDirectory()) {
      const found = await findFile(path.join(dir, e.name), name, depth - 1);
      if (found) return found;
    }
  }
  return null;
}

export class CamillaDspService {
  private releaseCache: { at: number; release: CamillaRelease | null } | null = null;

  constructor(private readonly paths: CamillaPaths = DEFAULT_CAMILLA_PATHS) {}

  get binaryPath(): string {
    return this.paths.binary;
  }

  private runPrivileged(argv: string[], opts?: RunOptions) {
    return needsSudo() ? run('sudo', argv, opts) : run(argv[0], argv.slice(1), opts);
  }

  async isInstalled(): Promise<boolean> {
    try {
      await fs.promises.access(this.paths.binary, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }

  async getInstalledVersion(): Promise<string | null> {
    if (!(await this.isInstalled())) return null;
    try {
      const { stdout } = await run(this.paths.binary, ['--version'], { timeoutMs: 5000 });
      return parseCamillaVersion(stdout);
    } catch {
      return null;
    }
  }

  async isLoopbackLoaded(): Promise<boolean> {
    try {
      const cards = await fs.promises.readFile(this.paths.procCards, 'utf-8');
      return /\[Loopback\s*\]/.test(cards);
    } catch {
      return false;
    }
  }

  private async isLoopbackConfigured(): Promise<boolean> {
    try {
      await fs.promises.access(this.paths.modulesLoadFile);
      return true;
    } catch {
      return false;
    }
  }

  private enabledCount(): number {
    const row = db.prepare('SELECT COUNT(*) AS n FROM dsp_settings WHERE enabled = 1').get() as { n: number };
    return row.n;
  }

  async getLatestRelease(): Promise<CamillaRelease | null> {
    if (this.releaseCache && Date.now() - this.releaseCache.at < RELEASE_CACHE_MS) return this.releaseCache.release;
    const response = await fetch(GITHUB_RELEASES_URL, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!response.ok) throw new Error(`GitHub API returned ${response.status} for CamillaDSP releases`);
    const release = selectV4Release(await response.json());
    this.releaseCache = { at: Date.now(), release };
    return release;
  }

  async getStatus(): Promise<DspStatus> {
    const [version, loopbackLoaded, loopbackConfigured] = await Promise.all([
      this.getInstalledVersion(),
      this.isLoopbackLoaded(),
      this.isLoopbackConfigured(),
    ]);
    let latestVersion: string | null = null;
    try {
      latestVersion = (await this.getLatestRelease())?.version ?? null;
    } catch (err) {
      log.warn({ err }, 'Could not check for CamillaDSP releases');
    }
    const installed = version !== null || (await this.isInstalled());
    const current = version ? parseSemver(version) : null;
    const latest = latestVersion ? parseSemver(latestVersion) : null;
    return {
      installed,
      version,
      latestVersion,
      updateAvailable: !!(installed && current && latest && compareSemver(latest, current) > 0),
      arch: hostAssetName(),
      loopbackLoaded,
      loopbackConfigured,
      enabledCount: this.enabledCount(),
      maxInstances: DSP_MAX_SUBDEVICES,
    };
  }

  /**
   * Validates a config with `camilladsp --check`. Runs as the app's own user:
   * checking reads the file and touches no audio device.
   */
  async checkConfig(content: string): Promise<{ ok: true } | { ok: false; error: string }> {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'snapmanager-dsp-check-'));
    try {
      const file = path.join(dir, 'config.yml');
      await fs.promises.writeFile(file, content, 'utf-8');
      await run(this.paths.binary, ['--check', file], { timeoutMs: 10_000 });
      return { ok: true };
    } catch (err) {
      if (err instanceof ExecError) return { ok: false, error: firstErrorLine(err.stdout, err.stderr) };
      throw err;
    } finally {
      await fs.promises.rm(dir, { recursive: true, force: true });
    }
  }

  /** Job body: installs or updates the binary, then sets up snd-aloop. */
  async install(opts: { afterInstall?: () => Promise<void> } = {}): Promise<string> {
    const assetName = hostAssetName();
    if (!assetName) throw new Error(`CamillaDSP has no Linux build for this architecture (${process.arch})`);

    jobService.log('Looking up the latest CamillaDSP 4.x release...');
    this.releaseCache = null;
    const release = await this.getLatestRelease();
    if (!release) throw new Error('No CamillaDSP 4.x release found on GitHub');
    const asset = release.assets.find(a => a.name === assetName);
    if (!asset) throw new Error(`CamillaDSP ${release.tag} has no ${assetName} download`);

    const downloadDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'snapmanager-camilladsp-dl-'));
    const extractDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'snapmanager-camilladsp-x-'));
    try {
      const archive = path.join(downloadDir, assetName);
      jobService.log(`Downloading CamillaDSP ${release.tag} (${assetName})...`);
      await run('wget', ['-qO', archive, asset.url], { timeoutMs: 5 * 60 * 1000 });
      const stat = await fs.promises.stat(archive);
      if (stat.size === 0) throw new Error('Downloaded CamillaDSP archive is empty');

      if (asset.digest?.startsWith('sha256:')) {
        const expected = asset.digest.slice('sha256:'.length).toLowerCase();
        const actual = await sha256File(archive);
        if (actual !== expected) {
          throw new Error(`CamillaDSP download does not match its published SHA-256 (expected ${expected}, got ${actual})`);
        }
        jobService.log('Checksum verified.');
      } else {
        jobService.log('GitHub published no checksum for this file; skipping verification.');
      }

      jobService.log('Extracting...');
      await run('tar', ['-xzf', archive, '-C', extractDir]);
      const binary = await findFile(extractDir, 'camilladsp');
      if (!binary) throw new Error('No camilladsp executable in the downloaded archive');

      jobService.log(`Installing to ${this.paths.binary}...`);
      await this.runPrivileged(['cp', binary, this.paths.binary]);
      await this.runPrivileged(['chmod', '755', this.paths.binary]);
    } finally {
      await fs.promises.rm(downloadDir, { recursive: true, force: true });
      await fs.promises.rm(extractDir, { recursive: true, force: true });
    }

    const version = await this.getInstalledVersion();
    if (!version) throw new Error('CamillaDSP was copied but does not run on this machine');
    jobService.log(`CamillaDSP ${version} installed.`);

    const loopbackMessage = await this.setupLoopback();
    jobService.log(loopbackMessage);

    if (opts.afterInstall) {
      jobService.log('Restarting zones that use DSP...');
      await opts.afterInstall();
    }

    return `CamillaDSP ${version} installed. ${loopbackMessage}`;
  }

  /** Writes the module files and loads snd-aloop. Never throws for a refused modprobe. */
  async setupLoopback(): Promise<string> {
    await installPrivilegedFile(
      this.paths.modulesLoadFile,
      '# Written by Snapcast Manager: ALSA loopback for CamillaDSP zones.\nsnd-aloop\n',
      { mode: 0o644 },
    );

    if (!(await this.otherModprobeOptionsExist())) {
      await installPrivilegedFile(
        this.paths.modprobeFile,
        '# Written by Snapcast Manager: one loopback card with 8 substreams, one per DSP zone.\noptions snd-aloop pcm_substreams=8\n',
        { mode: 0o644 },
      );
    } else {
      log.info('snd-aloop options are already set elsewhere in /etc/modprobe.d; leaving them alone');
    }

    if (await this.isLoopbackLoaded()) return 'ALSA loopback is loaded.';
    try {
      await this.runPrivileged(['modprobe', 'snd-aloop']);
    } catch (err) {
      log.warn({ err }, 'modprobe snd-aloop failed');
    }
    if (await this.isLoopbackLoaded()) return 'ALSA loopback loaded.';
    return 'ALSA loopback could not be loaded now; it will load after a reboot (or re-run install.sh to allow loading it immediately).';
  }

  private async otherModprobeOptionsExist(): Promise<boolean> {
    let entries: string[];
    try {
      entries = await fs.promises.readdir(this.paths.modprobeDir);
    } catch {
      return false;
    }
    for (const name of entries) {
      const full = path.join(this.paths.modprobeDir, name);
      if (full === this.paths.modprobeFile || !name.endsWith('.conf')) continue;
      try {
        const text = await fs.promises.readFile(full, 'utf-8');
        if (/^\s*options\s+snd[-_]aloop\b/m.test(text)) return true;
      } catch {
        // unreadable file: not ours to judge
      }
    }
    return false;
  }

  /** Job body: removes the binary and this app's module files. */
  async uninstall(): Promise<string> {
    if (this.enabledCount() > 0) {
      throw new DspConflictError('Turn off DSP on every zone before removing CamillaDSP');
    }
    jobService.log('Removing CamillaDSP...');
    await this.runPrivileged(['rm', '-f', this.paths.binary, this.paths.modulesLoadFile, this.paths.modprobeFile]);
    return 'CamillaDSP removed. The ALSA loopback stays loaded until the next reboot.';
  }
}

export const camillaDspService = new CamillaDspService();
