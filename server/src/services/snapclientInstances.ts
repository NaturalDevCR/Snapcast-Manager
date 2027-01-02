// Shell-free snapclient-instance management, built on top of
// `platform/exec.ts` / `platform/systemd.ts` / `platform/files.ts` (Tasks
// 4-5, already merged) -- see those files' headers for the shell-free
// contract this module relies on.
//
// SECURITY: `:id` (arrives straight from the URL path via
// routes/snapclientInstances.ts) MUST NEVER be trusted on its own. It used
// to be interpolated directly into `systemctl .../journalctl .../rm ...`
// shell command strings run as root, which was a real, currently-
// exploitable root command injection (`DELETE /api/snapclient-instances/%3B%20rm%20-rf%20%2F%20%23`
// ran `; rm -rf / #` as root -- see the Task 8 brief / design-spec finding
// #2). Every function below that does something privileged with an `id`
// (deleteInstance, controlInstance, getInstanceStatus, getInstanceLogs,
// updateInstance) now calls `getRow(id)` FIRST and bails out (see that
// method's docstring for the chosen not-found convention) BEFORE building
// any unit name or calling any platform function. An attacker-supplied id
// that isn't a real row's id can never reach a systemctl/rm/journalctl
// call -- this is a complete check because these are the app's OWN
// instances, created through its OWN API (unlike Task 6's
// `existingServiceName`, there is no external discovery scan needed here).
// `assertValidUnitName()` is still applied to every derived unit name as
// defense in depth, matching the pattern established in Tasks 6-7.

import { randomUUID } from 'crypto';
import * as path from 'path';
import db from '../database';
import { logger } from '../logger';
import { directiveValues, unitText, unprivilegedUserExists, UNPRIVILEGED_GROUP, UNPRIVILEGED_USER } from '../platform/unitFile';
import { run, needsSudo, ExecError } from '../platform/exec';
import {
  control as systemdControl,
  activeState,
  daemonReload,
  logs as systemdLogs,
  assertValidUnitName,
} from '../platform/systemd';
import { installPrivilegedFile, readTextFile } from '../platform/files';
import {
  ALSA_CONF,
  ALSA_CONF_PATH,
  buildToneSamples,
  canonicalOutputPath,
  cardNumberForId,
  cardNumberForPath,
  isAudioOutputDevice,
  isOutputMode,
  isValidOutputPath,
  LAUNCH_STATE_DIR,
  LAUNCHER_PATH,
  listPhysicalOutputs,
  listSilentUsbAudio,
  pcmForMode,
  portLabel,
  readLaunchState,
  TONE,
  type LastStart,
  type OutputMode,
  type PhysicalOutput,
} from './snapclientOutputs';
import { diagnoseZones as buildDiagnosis, HW_NAME, type ZoneDiagnosis } from './snapclientDiagnostics';
import type { SilentUsbAudio } from '@shared/snapclientInstances';
import { dspRouteFor, type DspRoute } from '../dsp/route';
import { loopbackPlaybackDevice } from '../dsp/config';

const log = logger.child({ component: 'snapclientInstances' });

export interface SnapclientInstance {
  id: string;
  name: string;
  host: string;
  port: number;
  soundcard: string;
  hostId: string | null;
  instanceNum: number;
  enabled: boolean;
  outputPath: string | null;
  outputDev: number | null;
  notes: string;
  outputMode: OutputMode;
  status?: string;
}

/** Longest note accepted for an instance. */
export const NOTES_MAX_LENGTH = 500;

export interface SnapclientInstanceView extends SnapclientInstance {
  status: string;
  outputPort: string | null;
  lastStart: LastStart | null;
  mixerCard: string | null;
}

export interface InstanceInput {
  name: string;
  host: string;
  port: number;
  hostId?: string;
  soundcard?: string;
  outputPath?: string;
  outputDev?: number;
  confirmedTone?: boolean;
  notes?: string;
  outputMode?: OutputMode;
}

export interface PhysicalOutputView extends PhysicalOutput {
  inUseBy: { id: string; name: string } | null;
}

/** A rejected output choice; routes map it to HTTP 400. */
export class OutputSelectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OutputSelectionError';
  }
}

/** Turns the unique-index violation of two zones on one port into a rejected choice. */
function mapOutputConflict(err: unknown): unknown {
  const e = err as { code?: string; message?: string };
  if (e?.code === 'SQLITE_CONSTRAINT_UNIQUE' && /output_path/.test(e.message ?? '')) {
    return new OutputSelectionError('This output is already used by another instance.');
  }
  return err;
}

/** A test tone that could not play; `pcm` is set once the output resolved. */
export class ToneError extends Error {
  constructor(message: string, readonly pcm: string | null = null) {
    super(message);
    this.name = 'ToneError';
  }
}

export type StoredInstance = Omit<SnapclientInstance, 'status'>;

function rowToInstance(r: any): StoredInstance {
  return {
    id: r.id,
    name: r.name,
    host: r.host,
    port: r.port,
    soundcard: r.soundcard,
    hostId: r.host_id,
    instanceNum: r.instance_num ?? 1,
    enabled: r.enabled === 1,
    outputPath: r.output_path ?? null,
    outputDev: r.output_dev ?? null,
    notes: r.notes ?? '',
    outputMode: isOutputMode(r.output_mode) ? r.output_mode : 'stereo',
  };
}

/**
 * Notes and output mode for a create (row = null) or update. Validated
 * here so every caller gets the same check. A legacy instance can only use mono
 * or balanced when its saved name is a plain card/device (hw:CARD=A,DEV=0).
 */
function chooseExtras(
  data: Partial<InstanceInput>,
  row: StoredInstance | null,
  soundcard: string,
  physical: boolean,
): { notes: string; outputMode: OutputMode } {
  const notes = data.notes ?? row?.notes ?? '';
  if (typeof notes !== 'string' || notes.length > NOTES_MAX_LENGTH) {
    throw new OutputSelectionError(`Notes must be text of at most ${NOTES_MAX_LENGTH} characters.`);
  }
  const outputMode = data.outputMode ?? row?.outputMode ?? 'stereo';
  if (!isOutputMode(outputMode)) throw new OutputSelectionError('Invalid output mode.');
  if (!physical && pcmForMode(soundcard, outputMode) === null) {
    throw new OutputSelectionError(`Mono and balanced output need a card and device name like hw:CARD=A,DEV=0, not "${soundcard}".`);
  }
  return { notes, outputMode };
}

/**
 * `host` and `hostId` are written into SNAPCLIENT_OPTS, which systemd and
 * snapclient-launch.sh split on spaces: "Pool -> General" would reach
 * snapclient as three arguments and it exits with "Unknown command line
 * argument: '->'". Quotes, `$`, backslashes and control characters would
 * break the env file itself. Validated here so every caller gets the same check.
 */
function singleArgument(value: unknown, label: string): string {
  const text = typeof value === 'string' ? value.trim() : null;
  if (text === null || (text !== '' && !/^(?!-)[^\s\p{C}"'\\$`]+$/u.test(text))) {
    throw new OutputSelectionError(`${label} cannot contain spaces, quotes, $ or backslashes, or start with "-". Use something like living-room.`);
  }
  return text;
}

/** The host and hostId sent by the client, checked; fields not sent stay out. */
function checkedArguments(data: Partial<InstanceInput>): { host?: string; hostId?: string | null } {
  return {
    ...(data.host != null && { host: singleArgument(data.host, 'Snapserver host') }),
    ...(data.hostId !== undefined && { hostId: singleArgument(data.hostId ?? '', 'Host ID') || null }),
  };
}

export function isPhysical(instance: StoredInstance): instance is StoredInstance & { outputPath: string; outputDev: number } {
  return instance.outputPath != null && instance.outputDev != null;
}

export interface AudioDevice {
  cardNumber: number;
  cardId: string;
  cardName: string;
  device: number;
  deviceName: string;
  hwId: string;
  label: string;
}

const ENV_DIR = '/etc/snapclient-manager';

function serviceFileName(id: string): string {
  return `/etc/systemd/system/snapclient-manager-${id}.service`;
}

function envFileName(id: string): string {
  return `${ENV_DIR}/${id}.env`;
}

/** Bare-plus-suffix systemd unit name for a given instance id. */
function unitName(id: string): string {
  return `snapclient-manager-${id}.service`;
}

/** With a DSP route the snapclient plays to the loopback, so even a physical-port instance runs snapclient directly. */
export function buildServiceContent(instance: StoredInstance, route: DspRoute | null = null): string {
  if (isPhysical(instance) && !route) {
    // The launcher resolves the port to hw:N,D on every start (boot,
    // manual start, systemd's automatic restart). RuntimeDirectory holds
    // its state file; Preserve keeps it after a failure so the panel can
    // show why the instance is not playing.
    return `[Unit]
Description=Snapcast client - ${unitText(instance.name)}
After=network-online.target sound.target
Wants=network-online.target

[Service]
Type=simple
User=${UNPRIVILEGED_USER}
Group=${UNPRIVILEGED_GROUP}
EnvironmentFile=${envFileName(instance.id)}
RuntimeDirectory=snapclient-manager/${instance.id}
RuntimeDirectoryPreserve=yes
ExecStart=${LAUNCHER_PATH}
Restart=on-failure
RestartSec=5
# The launcher exits 143 when systemd stops it; that is a clean stop, not a
# failure. Exit 2 (invalid input) and 3 (link is not a sound card) cannot
# heal by themselves, so they must not restart every 5 s. Exits 4, 5 and 6
# (PCM missing, port missing, port moved) still restart.
SuccessExitStatus=143
RestartPreventExitStatus=2 3

[Install]
WantedBy=multi-user.target
`;
  }
  return `[Unit]
Description=Snapcast client - ${unitText(instance.name)}
After=network-online.target sound.target
Wants=network-online.target

[Service]
Type=simple
User=${UNPRIVILEGED_USER}
Group=${UNPRIVILEGED_GROUP}
EnvironmentFile=${envFileName(instance.id)}
ExecStart=/usr/bin/snapclient $SNAPCLIENT_OPTS
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
`;
}

/**
 * Env file for an instance. With a DSP route the snapclient plays into its
 * DSP's loopback substream instead of the card, physical port or not (the
 * DSP unit resolves the port then): `--sampleformat` matches the S32_LE
 * capture CamillaDSP opens there (whoever opens a loopback substream first
 * fixes its format), and `--latency` tells snapclient how much later the
 * audio really comes out, so the zone stays in sync with the others.
 */
export function buildEnvContent(instance: StoredInstance, route: DspRoute | null = null): string {
  // Always set --hostID (user-provided or instance's own unique DB id) so each
  // instance registers as a distinct client on the snapserver even on the same machine.
  // Always set --instance N so the snapserver shows the correct instance number.
  const hostId = instance.hostId || instance.id;
  if (isPhysical(instance) && !route) {
    const opts = `-h ${instance.host} -p ${instance.port} --hostID ${hostId} --instance ${instance.instanceNum}`;
    // Stereo adds no line, so existing env files stay byte for byte the same.
    const mode = instance.outputMode !== 'stereo' ? `SNAPCLIENT_OUTPUT_MODE="${instance.outputMode}"\n` : '';
    return `# Snapclient instance: ${unitText(instance.name)}\nSNAPCLIENT_OPTS="${opts}"\nSNAPCLIENT_OUTPUT_PATH="${instance.outputPath}"\nSNAPCLIENT_OUTPUT_DEV="${instance.outputDev}"\n${mode}`;
  }
  // With DSP the snapclient plays plain stereo into the loopback; the
  // output mode is applied to CamillaDSP's output instead (services/dsp.ts).
  const soundcard = route
    ? loopbackPlaybackDevice(route.subdevice)
    : (pcmForMode(instance.soundcard, instance.outputMode) ?? instance.soundcard);
  let opts = `-h ${instance.host} -p ${instance.port} -s ${soundcard} --hostID ${hostId} --instance ${instance.instanceNum}`;
  if (route) opts += ` --sampleformat ${route.samplerate}:32:* --latency ${route.latencyMs}`;
  return `# Snapclient instance: ${unitText(instance.name)}\nSNAPCLIENT_OPTS="${opts}"\n`;
}

export function envFilePath(id: string): string {
  return envFileName(id);
}

export class SnapclientInstanceService {
  private alsaConfInstalled = false;

  constructor(
    private readonly alsaRoot = '/',
    private readonly stateDir = LAUNCH_STATE_DIR,
    private readonly alsaConfPath = ALSA_CONF_PATH,
  ) {}

  /**
   * Writes the snapmgr_mono / snapmgr_balanced PCMs that mono and balanced
   * instances open. Once per process; throws if it cannot be written, so
   * saving such an instance fails instead of leaving it silent.
   */
  private async ensureAlsaConfig(): Promise<void> {
    if (this.alsaConfInstalled) return;
    const dir = path.dirname(this.alsaConfPath);
    await (needsSudo() ? run('sudo', ['mkdir', '-p', dir]) : run('mkdir', ['-p', dir]));
    await installPrivilegedFile(this.alsaConfPath, ALSA_CONF, { mode: 0o644 });
    this.alsaConfInstalled = true;
  }

  /** At startup: refresh the ALSA PCMs if an instance uses them. Never throws. */
  async installAlsaConfigIfUsed(): Promise<void> {
    const used = db.prepare("SELECT 1 FROM snapclient_instances WHERE output_mode != 'stereo' LIMIT 1").get();
    if (!used) return;
    try {
      await this.ensureAlsaConfig();
    } catch (err) {
      log.error({ err }, `Could not write ${this.alsaConfPath}; mono and balanced instances will not play`);
    }
  }

  /** Read-only: the PCM each zone uses now and who holds it. */
  async diagnoseZones(): Promise<ZoneDiagnosis[]> {
    const rows = (db.prepare('SELECT * FROM snapclient_instances ORDER BY created_at ASC').all() as any[]).map(rowToInstance);
    const zones = await Promise.all(
      rows.map(async r => ({ ...r, status: (await this.getInstanceStatus(r.id)) ?? 'unknown' })),
    );
    return buildDiagnosis(zones, this.alsaRoot);
  }

  /** Physical ports with the instance using each one, if any. */
  /** USB audio devices that are connected but have no ALSA card. */
  listSilentUsbAudio(): Promise<SilentUsbAudio[]> {
    return listSilentUsbAudio(this.alsaRoot);
  }

  async listOutputs(): Promise<PhysicalOutputView[]> {
    const outputs = await listPhysicalOutputs(this.alsaRoot);
    const rows = (db.prepare('SELECT * FROM snapclient_instances ORDER BY created_at ASC').all() as any[]).map(rowToInstance);
    const legacyCards = new Map<string, number | null>();
    for (const inst of rows) {
      const m = HW_NAME.exec(inst.soundcard);
      if (!isPhysical(inst) && m && !legacyCards.has(m[1])) {
        legacyCards.set(m[1], /^\d+$/.test(m[1]) ? parseInt(m[1], 10) : await cardNumberForId(m[1], this.alsaRoot));
      }
    }
    return outputs.map(o => {
      const user = rows.find(inst => {
        if (isPhysical(inst)) {
          return canonicalOutputPath(inst.outputPath) === canonicalOutputPath(o.path) && inst.outputDev === o.device;
        }
        const m = HW_NAME.exec(inst.soundcard);
        return !!m && legacyCards.get(m[1]) === o.cardNumber && parseInt(m[2], 10) === o.device;
      });
      return { ...o, inUseBy: user ? { id: user.id, name: user.name } : null };
    });
  }

  /**
   * Decides the output columns for a create (row = null) or update.
   * A new or changed port must be connected now, unused by another
   * instance, and confirmed by the user after the test tone.
   */
  private async chooseOutput(
    data: Partial<InstanceInput>,
    row: StoredInstance | null,
  ): Promise<{ soundcard: string; outputPath: string | null; outputDev: number | null }> {
    // null counts as absent so a GET-then-PUT of a whole object works;
    // there is no switch back from a port to a name.
    if (data.outputPath == null) {
      if (row) {
        return isPhysical(row)
          ? { soundcard: row.soundcard, outputPath: row.outputPath, outputDev: row.outputDev }
          : { soundcard: data.soundcard ?? row.soundcard, outputPath: null, outputDev: null };
      }
      if (!data.soundcard) throw new OutputSelectionError('Choose an output for this instance.');
      return { soundcard: data.soundcard, outputPath: null, outputDev: null };
    }

    const dev = data.outputDev;
    if (!isValidOutputPath(data.outputPath) || dev === undefined || !Number.isInteger(dev) || dev < 0) {
      throw new OutputSelectionError('Invalid output port.');
    }
    const outputPath = canonicalOutputPath(data.outputPath);
    if (row && isPhysical(row) && canonicalOutputPath(row.outputPath) === outputPath && row.outputDev === dev) {
      return { soundcard: row.soundcard, outputPath: row.outputPath, outputDev: row.outputDev };
    }
    if (data.confirmedTone !== true) {
      throw new OutputSelectionError('Play the test tone on the new output and confirm you heard it before saving.');
    }
    const output = (await this.listOutputs()).find(o => canonicalOutputPath(o.path) === outputPath && o.device === dev);
    if (!output) {
      throw new OutputSelectionError(`Output ${portLabel(outputPath)} (PCM ${dev}) is not connected right now.`);
    }
    if (output.inUseBy && output.inUseBy.id !== row?.id) {
      throw new OutputSelectionError(`Output ${output.port} is already used by ${output.inUseBy.name}.`);
    }
    return { soundcard: output.pcm, outputPath, outputDev: dev };
  }

  private async toView(instance: StoredInstance): Promise<SnapclientInstanceView> {
    let mixerCard: string | null;
    let lastStart: LastStart | null = null;
    if (isPhysical(instance)) {
      const n = await cardNumberForPath(instance.outputPath, this.alsaRoot);
      mixerCard = n === null ? null : String(n);
      // A state file written for the port or PCM the instance used before a
      // switch would show the old output. With DSP on, the DSP unit opens
      // the port, so its launcher's state is the one that counts.
      const stateId = dspRouteFor(instance.id) ? `${instance.id}-dsp` : instance.id;
      const last = await readLaunchState(stateId, this.stateDir);
      if (last && canonicalOutputPath(last.path) === canonicalOutputPath(instance.outputPath) && last.dev === instance.outputDev) {
        lastStart = last;
      }
    } else {
      mixerCard = HW_NAME.exec(instance.soundcard)?.[1] ?? null;
    }
    return {
      ...instance,
      status: (await this.getInstanceStatus(instance.id)) ?? 'unknown',
      outputPort: isPhysical(instance) ? portLabel(instance.outputPath) : null,
      lastStart,
      mixerCard,
    };
  }

  /**
   * Resolves `id` against the database FIRST, before any privileged
   * operation builds a unit name from it. Returns the raw DB row, or
   * `null` if no such instance exists.
   *
   * Not-found convention (chosen for this file, applied consistently
   * across all five id-taking functions): return `null` / `false`, never
   * throw. `updateInstance()` already established this convention before
   * this task (`if (!row) return null`); `deleteInstance()` and
   * `controlInstance()` (both previously `Promise<void>`) now return
   * `Promise<boolean>` (`false` = not found) instead, and
   * `getInstanceStatus()`/`getInstanceLogs()` now return `string | null`
   * (`null` = not found). This mirrors the existing, lower-risk contract
   * already in place for `updateInstance()` rather than introducing a new
   * throw-based convention for the other four -- see the Task 8 report for
   * the full rationale and the corresponding route-layer changes (every
   * one of these five now maps its "not found" signal to HTTP 404).
   */
  private getRow(id: string): any | null {
    const row = db.prepare('SELECT * FROM snapclient_instances WHERE id = ?').get(id);
    return row ?? null;
  }

  /** hw:N,D for a port, resolved by the same launcher snapclient uses. */
  private async resolvePcm(outputPath: string, outputDev: number): Promise<string> {
    try {
      const { stdout } = await run('sh', [LAUNCHER_PATH, '--resolve'], {
        timeoutMs: 5_000,
        env: {
          SNAPCLIENT_OUTPUT_PATH: outputPath,
          SNAPCLIENT_OUTPUT_DEV: String(outputDev),
          SNAPCLIENT_LAUNCH_ROOT: this.alsaRoot === '/' ? '' : this.alsaRoot,
          RUNTIME_DIRECTORY: '',
        },
      });
      return stdout.trim();
    } catch (err) {
      if (err instanceof ExecError) {
        const reason = err.stderr.replace(/^snapclient-launch: /gm, '').trim() || err.message;
        throw new ToneError(`${portLabel(outputPath)}: ${reason}`);
      }
      throw err;
    }
  }

  private async playTone(pcm: string): Promise<void> {
    try {
      await run(
        'aplay',
        ['-q', '-t', 'raw', '-D', pcm, '-f', 'S16_LE', '-r', String(TONE.sampleRate), '-c', String(TONE.channels), '-'],
        { input: buildToneSamples(), timeoutMs: 10_000 },
      );
    } catch (err) {
      if (err instanceof ExecError) {
        const message = err.stderr.trim() || err.message;
        const hint = err.errno === 'ENOENT'
          ? '. Install alsa-utils (apt install alsa-utils), or update snapclient from this page, which installs it.'
          : /busy/i.test(message) ? ' Stop the instance that uses this output to test it.' : '';
        throw new ToneError(`${message}${hint}`, pcm);
      }
      throw err;
    }
  }

  /** Plays the tone on `pcm` the way an instance in `mode` would. */
  private async playToneInMode(pcm: string, mode: OutputMode): Promise<{ pcm: string }> {
    const played = pcmForMode(pcm, mode);
    if (played === null) throw new ToneError(`Mono and balanced output need a card and device name, not "${pcm}".`, pcm);
    if (mode !== 'stereo') {
      try {
        await this.ensureAlsaConfig();
      } catch (err: any) {
        throw new ToneError(`Could not write ${this.alsaConfPath}: ${err.message}`, pcm);
      }
    }
    await this.playTone(played);
    return { pcm: played };
  }

  /** Tone on an instance's own output. `null` if the instance does not exist. */
  async testInstanceTone(id: string): Promise<{ pcm: string } | null> {
    const row = this.getRow(id);
    if (!row) return null;
    const instance = rowToInstance(row);
    const pcm = isPhysical(instance)
      ? await this.resolvePcm(instance.outputPath, instance.outputDev)
      : instance.soundcard;
    return this.playToneInMode(pcm, instance.outputMode);
  }

  /** Tone on a port before saving it. Only plain by-path names are accepted. */
  async testOutputTone(outputPath: string, outputDev: number, outputMode: OutputMode = 'stereo'): Promise<{ pcm: string }> {
    if (!isValidOutputPath(outputPath) || !Number.isInteger(outputDev) || outputDev < 0) {
      throw new ToneError('Invalid output port.');
    }
    if (!isOutputMode(outputMode)) throw new ToneError('Invalid output mode.');
    const pcm = await this.resolvePcm(canonicalOutputPath(outputPath), outputDev);
    return this.playToneInMode(pcm, outputMode);
  }

  /** Best-effort `mkdir -p ENV_DIR`, sudo-prefixed via argv when needed. */
  private async ensureEnvDir(): Promise<void> {
    try {
      if (needsSudo()) {
        await run('sudo', ['mkdir', '-p', ENV_DIR]);
      } else {
        await run('mkdir', ['-p', ENV_DIR]);
      }
    } catch (err) {
      console.warn(`[snapclientInstances] Could not create ${ENV_DIR}:`, err);
    }
  }

  private async writeFiles(instance: StoredInstance): Promise<void> {
    if (instance.outputMode !== 'stereo') await this.ensureAlsaConfig();
    await this.ensureEnvDir();
    const route = dspRouteFor(instance.id);
    await installPrivilegedFile(envFileName(instance.id), buildEnvContent(instance, route), { mode: 0o644 });
    await installPrivilegedFile(serviceFileName(instance.id), buildServiceContent(instance, route), { mode: 0o644 });
    await daemonReload();
  }

  private async removeFiles(id: string): Promise<void> {
    const sudo = needsSudo();
    const envPath = envFileName(id);
    const svcPath = serviceFileName(id);
    try {
      if (sudo) {
        await run('sudo', ['rm', '-f', envPath]);
      } else {
        await run('rm', ['-f', envPath]);
      }
    } catch {
      // best-effort, matches pre-migration .catch(() => {}) behavior
    }
    try {
      if (sudo) {
        await run('sudo', ['rm', '-f', svcPath]);
      } else {
        await run('rm', ['-f', svcPath]);
      }
    } catch {
      // best-effort, matches pre-migration .catch(() => {}) behavior
    }
    await daemonReload().catch(() => {});
  }

  /** Returns the next available sequential instance number. */
  private getNextInstanceNum(): number {
    const result = db.prepare('SELECT MAX(instance_num) as max FROM snapclient_instances').get() as any;
    return (result?.max ?? 0) + 1;
  }

  async listInstances(): Promise<SnapclientInstanceView[]> {
    const rows = db.prepare('SELECT * FROM snapclient_instances ORDER BY created_at ASC').all() as any[];
    return Promise.all(rows.map(r => this.toView(rowToInstance(r))));
  }

  async createInstance(data: InstanceInput): Promise<SnapclientInstanceView> {
    const args = checkedArguments(data);
    const host = args.host || '127.0.0.1';
    const hostId = args.hostId ?? null;
    const output = await this.chooseOutput(data, null);
    const extras = chooseExtras(data, null, output.soundcard, output.outputPath !== null);
    // randomUUID() (Task 8): the previous `inst-${Date.now()}` scheme could
    // collide when two instances were created within the same millisecond,
    // or across a clock change. Existing `inst-<timestamp>` ids keep working.
    const id = randomUUID();
    const instanceNum = this.getNextInstanceNum();
    // The unique index on (output_path, output_dev) decides a race between
    // two creates; this runs before any unit or env file is written.
    try {
      db.prepare(
        'INSERT INTO snapclient_instances (id, name, host, port, soundcard, host_id, instance_num, output_path, output_dev, notes, output_mode) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      ).run(id, data.name, host, data.port, output.soundcard, hostId, instanceNum, output.outputPath, output.outputDev, extras.notes, extras.outputMode);
    } catch (err) {
      throw mapOutputConflict(err);
    }

    const instance: StoredInstance = {
      id,
      name: data.name,
      host,
      port: data.port || 1704,
      soundcard: output.soundcard,
      hostId,
      instanceNum,
      enabled: true,
      outputPath: output.outputPath,
      outputDev: output.outputDev,
      ...extras,
    };

    try {
      await this.writeFiles(instance);
    } catch (err) {
      // Otherwise the zone stays listed without a unit, holding its output.
      db.prepare('DELETE FROM snapclient_instances WHERE id = ?').run(id);
      await this.removeFiles(id);
      throw err;
    }
    const unit = unitName(id);
    assertValidUnitName(unit);
    await systemdControl(unit, 'enable').catch(() => {});
    await systemdControl(unit, 'start').catch(err => {
      console.warn(`Instance ${id} start warning: ${err.message}`);
    });

    return this.toView(instance);
  }

  async updateInstance(id: string, data: Partial<InstanceInput>): Promise<SnapclientInstanceView | null> {
    const row = this.getRow(id);
    if (!row) return null;
    const current = rowToInstance(row);
    const args = checkedArguments(data);
    const output = await this.chooseOutput(data, current);
    const extras = chooseExtras(data, current, output.soundcard, output.outputPath !== null);

    // host_id and instance_num identify this client on the snapserver;
    // changing the output never touches them.
    const updated: StoredInstance = {
      ...current,
      name: data.name ?? current.name,
      host: args.host ?? current.host,
      port: data.port ?? current.port,
      hostId: args.hostId !== undefined ? args.hostId : current.hostId,
      soundcard: output.soundcard,
      outputPath: output.outputPath,
      outputDev: output.outputDev,
      ...extras,
    };

    try {
      db.prepare(
        'UPDATE snapclient_instances SET name=?, host=?, port=?, soundcard=?, host_id=?, output_path=?, output_dev=?, notes=?, output_mode=? WHERE id=?'
      ).run(updated.name, updated.host, updated.port, updated.soundcard, updated.hostId, updated.outputPath, updated.outputDev, updated.notes, updated.outputMode, id);
    } catch (err) {
      throw mapOutputConflict(err);
    }

    // A note changes nothing snapclient sees; do not interrupt playback for it.
    const filesChanged =
      buildEnvContent(updated) !== buildEnvContent(current) || buildServiceContent(updated) !== buildServiceContent(current);
    if (!filesChanged) return this.toView(updated);

    await this.writeFiles(updated);
    const unit = unitName(id);
    assertValidUnitName(unit);
    await systemdControl(unit, 'restart').catch(() => {});

    return this.toView(updated);
  }

  /** The instance as stored, or null. Used by services/dsp.ts. */
  getInstance(id: string): StoredInstance | null {
    const row = this.getRow(id);
    return row ? rowToInstance(row) : null;
  }

  /**
   * Rewrites the instance's env and unit files (picking up its current DSP
   * route) and restarts it if it is enabled. Called by services/dsp.ts when
   * DSP is turned on or off, or its sample rate or latency changes.
   * Returns false when `id` is not a real instance.
   */
  async applyRouting(id: string): Promise<boolean> {
    const row = this.getRow(id);
    if (!row) return false;
    const instance = rowToInstance(row);
    await this.writeFiles(instance);
    if (instance.enabled) {
      const unit = unitName(id);
      assertValidUnitName(unit);
      await systemdControl(unit, 'restart').catch(err => {
        log.warn({ err }, `Could not restart snapclient "${instance.name}" after a DSP change`);
      });
    }
    return true;
  }

  /**
   * Moves units this app generated off root. Runs at every startup and is
   * idempotent. Custom units are logged and left alone. Never throws.
   */
  async migrateUnitsToUnprivileged(): Promise<void> {
    const rows = db.prepare('SELECT * FROM snapclient_instances ORDER BY created_at ASC').all() as any[];
    if (rows.length === 0) return;
    if (!(await unprivilegedUserExists())) {
      log.warn('User snapaudio does not exist; snapclient instances keep running as root until install.sh is re-run');
      return;
    }
    for (const row of rows) {
      try {
        await this.migrateOneUnit(rowToInstance(row));
      } catch (err) {
        log.error({ err }, `Could not move snapclient instance "${row.name}" off root`);
      }
    }
  }

  private async migrateOneUnit(instance: StoredInstance): Promise<void> {
    let onDisk: string;
    try {
      onDisk = await readTextFile(serviceFileName(instance.id));
    } catch {
      return;
    }
    if (directiveValues(onDisk, 'User').length > 0) return;

    const current = JSON.stringify(directiveValues(onDisk, 'ExecStart'));
    const generated = JSON.stringify(directiveValues(buildServiceContent(instance, dspRouteFor(instance.id)), 'ExecStart'));
    if (current !== generated) {
      log.warn(`Snapclient unit for "${instance.name}" has a custom ExecStart and still runs as root. Set User= manually.`);
      return;
    }

    await this.writeFiles(instance);
    if (instance.enabled) {
      const unit = unitName(instance.id);
      assertValidUnitName(unit);
      await systemdControl(unit, 'restart').catch(() => {});
    }
  }

  /** Returns `false` if `id` does not match a real instance (see `getRow()`), `true` on success. */
  async deleteInstance(id: string): Promise<boolean> {
    const row = this.getRow(id);
    if (!row) return false;

    const unit = unitName(id);
    assertValidUnitName(unit);
    await systemdControl(unit, 'stop').catch(() => {});
    await systemdControl(unit, 'disable').catch(() => {});
    await this.removeFiles(id);
    db.prepare('DELETE FROM snapclient_instances WHERE id = ?').run(id);
    return true;
  }

  /** Returns `false` if `id` does not match a real instance (see `getRow()`), `true` on success. */
  async controlInstance(id: string, action: 'start' | 'stop' | 'restart' | 'enable' | 'disable'): Promise<boolean> {
    const row = this.getRow(id);
    if (!row) return false;

    const unit = unitName(id);
    assertValidUnitName(unit);
    await systemdControl(unit, action);
    return true;
  }

  /** Returns `null` if `id` does not match a real instance (see `getRow()`). */
  async getInstanceStatus(id: string): Promise<string | null> {
    const row = this.getRow(id);
    if (!row) return null;

    const unit = unitName(id);
    assertValidUnitName(unit);
    return activeState(unit);
  }

  /**
   * Returns `null` if `id` does not match a real instance (see `getRow()`).
   *
   * `platform/systemd.ts`'s `logs()` already applies `needsSudo()`
   * internally to its `journalctl` call (see that file's `journalctl()`
   * helper) -- the old sudo-then-fallback-without-sudo retry that used to
   * live in this function is therefore unnecessary and has been dropped,
   * not reimplemented on top.
   */
  async getInstanceLogs(id: string): Promise<string | null> {
    const row = this.getRow(id);
    if (!row) return null;

    const unit = unitName(id);
    assertValidUnitName(unit);
    return systemdLogs(unit, 100);
  }

  async listAudioDevices(): Promise<AudioDevice[]> {
    // Run both sources in parallel: aplay -l and /proc/asound (readable without audio group)
    const [aplayDevices, procDevices] = await Promise.all([
      this.getDevicesViaAplay(),
      this.getDevicesViaProc(),
    ]);

    // Merge: use aplay as primary, fill in any cards /proc knows about that aplay missed
    const seen = new Set(aplayDevices.map(d => d.hwId));
    const merged = [...aplayDevices];
    for (const d of procDevices) {
      if (!seen.has(d.hwId)) {
        merged.push(d);
        seen.add(d.hwId);
      }
    }

    // Return only real audio output devices (exclude HDMI, SPDIF, DisplayPort, etc.)
    return merged.filter(d => isAudioOutputDevice(d.cardName, d.deviceName));
  }

  private async getDevicesViaAplay(): Promise<AudioDevice[]> {
    try {
      const { stdout } = await run('aplay', ['-l']);
      return this.parseAplayOutput(stdout);
    } catch {
      return [];
    }
  }

  private async getDevicesViaProc(): Promise<AudioDevice[]> {
    try {
      const [pcmResult, cardsResult] = await Promise.all([
        run('cat', ['/proc/asound/pcm']).catch(() => ({ stdout: '', stderr: '' })),
        run('cat', ['/proc/asound/cards']).catch(() => ({ stdout: '', stderr: '' })),
      ]);
      return this.parseProcAsound(pcmResult.stdout, cardsResult.stdout);
    } catch {
      return [];
    }
  }

  /** Parse /proc/asound/cards + /proc/asound/pcm to enumerate all playback devices. */
  private parseProcAsound(pcmOutput: string, cardsOutput: string): AudioDevice[] {
    // Parse cards: " 0 [Headphones     ]: driver - Long Card Name"
    const cardMap: Record<number, { id: string; name: string }> = {};
    const cardLineRegex = /^\s*(\d+)\s+\[(\S+)\s*\]\s*:\s*\S+\s+-\s*(.+)$/gm;
    let m: RegExpExecArray | null;
    while ((m = cardLineRegex.exec(cardsOutput)) !== null) {
      cardMap[parseInt(m[1])] = { id: m[2].trim(), name: m[3].trim() };
    }

    // Parse PCM: "00-00: Device Name : Device Name : playback N"
    const devices: AudioDevice[] = [];
    const pcmLineRegex = /^(\d+)-(\d+):\s+([^:]+):[^:]+:\s*playback/gm;
    while ((m = pcmLineRegex.exec(pcmOutput)) !== null) {
      const cardNum = parseInt(m[1]);
      const devNum = parseInt(m[2]);
      const deviceName = m[3].trim();
      const card = cardMap[cardNum];
      if (!card) continue;
      const hwId = `hw:CARD=${card.id},DEV=${devNum}`;
      devices.push({
        cardNumber: cardNum,
        cardId: card.id,
        cardName: card.name,
        device: devNum,
        deviceName,
        hwId,
        label: `${card.name} — ${deviceName} (${hwId})`,
      });
    }
    return devices;
  }

  private parseAplayOutput(output: string): AudioDevice[] {
    const devices: AudioDevice[] = [];
    const cardRegex = /^card (\d+): (\S+) \[([^\]]+)\], device (\d+): [^\[]+\[([^\]]+)\]/gm;
    let match;
    while ((match = cardRegex.exec(output)) !== null) {
      const cardNumber = parseInt(match[1]);
      const cardId = match[2];
      const cardName = match[3].trim();
      const device = parseInt(match[4]);
      const deviceName = match[5].trim();
      const hwId = `hw:CARD=${cardId},DEV=${device}`;
      devices.push({ cardNumber, cardId, cardName, device, deviceName, hwId, label: `${cardName} — ${deviceName} (${hwId})` });
    }
    return devices;
  }

  // Called after snapclient package install to disable the default service
  async postInstallSetup(): Promise<void> {
    await systemdControl('snapclient.service', 'stop').catch(() => {});
    await systemdControl('snapclient.service', 'disable').catch(() => {});
    await this.ensureEnvDir();
  }
}

export const snapclientInstanceService = new SnapclientInstanceService();
