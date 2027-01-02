// Per-instance DSP: turns a snapclient instance's CamillaDSP stage on and off,
// writes its config and unit, applies changes live, and exposes volume,
// mute, levels and presets. The CamillaDSP binary and the loopback module are
// services/camilladsp.ts's job.
//
// Same id rule as services/snapclientInstances.ts: every id-taking method
// resolves the instance row first and returns null/false when there is none,
// before any unit name or path is built from the id.
//
// Dependency direction: this module uses snapclientInstances.ts, never the
// other way round. routes/snapclientInstances.ts calls the hooks below
// (onInstanceDeleted, onInstanceControlled, onInstanceUpdated, summaries)
// so instance changes reach the DSP.

import { isDeepStrictEqual } from 'node:util';
import type { CalibrationChange } from '../dsp/schema';
import { randomUUID } from 'crypto';
import * as path from 'path';
import db from '../database';
import { logger } from '../logger';
import { run, needsSudo } from '../platform/exec';
import {
  control as systemdControl,
  activeState,
  daemonReload,
  logs as systemdLogs,
  assertValidUnitName,
  type SystemdAction,
} from '../platform/systemd';
import { installPrivilegedFile, readTextFile } from '../platform/files';
import { unitText, UNPRIVILEGED_GROUP, UNPRIVILEGED_USER } from '../platform/unitFile';
import { snapclientInstanceService, buildEnvContent, envFilePath, isPhysical } from './snapclientInstances';
import { LAUNCHER_PATH, pcmForMode } from './snapclientOutputs';
import { camillaDspService } from './camilladsp';
import { buildCamillaConfig, serializeCamillaConfig, dspLatencyMs, dspPort } from '../dsp/config';
import { computeResponse, autoPreampDb } from '../dsp/response';
import { DSP_MAX_SUBDEVICES, DSP_MAX_EQ_BANDS } from '../dsp/defaults';
import { getDspRow, parseStoredSettings, dspRouteFor, type DspRow } from '../dsp/route';
import { sendCommand, readLiveState, LevelStream, CamillaError, CamillaUnavailableError } from '../dsp/wsClient';
import { DspConflictError, DspConfigRejectedError } from '../dsp/errors';
import type {
  DspActionName,
  DspInstanceView,
  DspLiveState,
  DspPreset,
  DspPresetSettings,
  DspSettings,
  ResponseResult,
  UpdateDspInput,
} from '@shared/dsp';
import type { SnapclientDspSummary } from '@shared/snapclientInstances';

const log = logger.child({ component: 'dsp' });

export const DSP_CONFIG_DIR = '/etc/snapclient-manager/dsp';
const STATE_DIR_NAME = 'snapcast-dsp';

/**
 * Playback device in the stored config of a physical-port instance. Card
 * numbers change between boots, so camilladsp-run.sh fills in the PCM that
 * snapclient-launch.sh resolved, on every start.
 */
export const OUTPUT_PCM_PLACEHOLDER = '@OUTPUT_PCM@';
export const CAMILLA_RUN_PATH = path.join(__dirname, '../../scripts/camilladsp-run.sh');

export function dspUnitName(id: string): string {
  return `snapclient-manager-${id}-dsp.service`;
}

function dspUnitPath(id: string): string {
  return `/etc/systemd/system/${dspUnitName(id)}`;
}

function dspConfigPath(id: string): string {
  return `${DSP_CONFIG_DIR}/${id}.yml`;
}

type Instance = NonNullable<ReturnType<typeof snapclientInstanceService.getInstance>>;

type UnitInstance = Pick<Instance, 'id' | 'name'> & Partial<Pick<Instance, 'outputPath' | 'outputDev' | 'outputMode'>>;

export function buildDspServiceContent(instance: UnitInstance, subdevice: number, binary: string): string {
  const camillaOpts = `-p ${dspPort(subdevice)} -a 127.0.0.1 -s /var/lib/${STATE_DIR_NAME}/${instance.id}.yml -l warn`;
  const start =
    instance.outputPath != null && instance.outputDev != null
      ? // snapclient-launch.sh resolves and watches the port as it does for
        // snapclient, with camilladsp-run.sh in snapclient's place. The port
        // is in the unit, so moving the zone to another port changes the
        // unit and restarts it.
        `RuntimeDirectory=snapclient-manager/${instance.id}-dsp
RuntimeDirectoryPreserve=yes
Environment="SNAPCLIENT_OUTPUT_PATH=${instance.outputPath}"
Environment="SNAPCLIENT_OUTPUT_DEV=${instance.outputDev}"
Environment="SNAPCLIENT_OUTPUT_MODE=${instance.outputMode ?? 'stereo'}"
Environment="SNAPCLIENT_OPTS="
Environment="SNAPCLIENT_BIN=${CAMILLA_RUN_PATH}"
Environment="CAMILLA_BIN=${binary}"
Environment="CAMILLA_TEMPLATE=${dspConfigPath(instance.id)}"
Environment="CAMILLA_OPTS=${camillaOpts}"
ExecStart=${LAUNCHER_PATH}
Restart=always
RestartSec=5
# Same exit codes as the snapclient launcher: 143 is a clean stop, 2 and 3
# (invalid port settings) cannot heal by restarting.
SuccessExitStatus=143
RestartPreventExitStatus=2 3`
      : `ExecStart=${binary} ${camillaOpts} ${dspConfigPath(instance.id)}
Restart=always
RestartSec=2`;
  return `[Unit]
Description=CamillaDSP - ${unitText(instance.name)}
After=sound.target
Before=snapclient-manager-${instance.id}.service

[Service]
Type=simple
User=${UNPRIVILEGED_USER}
Group=${UNPRIVILEGED_GROUP}
StateDirectory=${STATE_DIR_NAME}
${start}
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6

[Install]
WantedBy=multi-user.target
`;
}

/**
 * The config as stored. CamillaDSP plays through the instance's output mode
 * (mono/balanced are ALSA devices around the card), since snapclient itself
 * plays plain stereo into the loopback. `checkDevice` replaces the
 * placeholder for `camilladsp --check`, with the PCM the port had when it
 * was saved.
 */
function configText(instance: Instance, settings: DspSettings, subdevice: number, checkDevice = false): string {
  const playbackDevice =
    isPhysical(instance) && !checkDevice
      ? OUTPUT_PCM_PLACEHOLDER
      : (pcmForMode(instance.soundcard, instance.outputMode) ?? instance.soundcard);
  return serializeCamillaConfig(buildCamillaConfig(settings, { subdevice, playbackDevice, title: instance.name }));
}

async function readOrNull(file: string): Promise<string | null> {
  try {
    return await readTextFile(file);
  } catch {
    return null;
  }
}

interface PresetRow {
  id: string;
  name: string;
  settings: string;
  created_at: string;
}

const PRESET_KEYS: (keyof DspPresetSettings)[] = [
  'channelMode',
  'preampMode',
  'preampDb',
  'eq',
  'crossover',
  'channels',
  'limiter',
];

function toPreset(row: PresetRow): DspPreset {
  const stored = parseStoredSettings(row.settings);
  const settings = Object.fromEntries(PRESET_KEYS.map(k => [k, stored[k]])) as unknown as DspPresetSettings;
  return { id: row.id, name: row.name, settings, createdAt: row.created_at };
}

export class DspService {
  /** Last queued change per instance; see serialize(). */
  private readonly queues = new Map<string, Promise<unknown>>();

  /** Runs changes to one instance in the order they arrived, never two at once. */
  private serialize<T>(id: string, task: () => Promise<T>): Promise<T> {
    const result = (this.queues.get(id) ?? Promise.resolve()).then(task);
    const settled = result.catch(() => {});
    this.queues.set(id, settled);
    void settled.then(() => {
      if (this.queues.get(id) === settled) this.queues.delete(id);
    });
    return result;
  }

  private runPrivileged(argv: string[]) {
    return needsSudo() ? run('sudo', argv) : run(argv[0], argv.slice(1));
  }

  private unit(id: string): string {
    const unit = dspUnitName(id);
    assertValidUnitName(unit);
    return unit;
  }

  private settingsOf(row: DspRow | null): DspSettings {
    return parseStoredSettings(row?.settings);
  }

  private saveRow(id: string, enabled: boolean, subdevice: number | null, settings: DspSettings): void {
    db.prepare(
      `INSERT INTO dsp_settings (instance_id, enabled, subdevice, settings, updated_at)
       VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
       ON CONFLICT(instance_id) DO UPDATE SET
         enabled = excluded.enabled, subdevice = excluded.subdevice,
         settings = excluded.settings, updated_at = CURRENT_TIMESTAMP`,
    ).run(id, enabled ? 1 : 0, subdevice, JSON.stringify(settings));
  }

  private allocateSubdevice(): number {
    const used = new Set(
      (db.prepare('SELECT subdevice FROM dsp_settings WHERE subdevice IS NOT NULL').all() as { subdevice: number }[]).map(
        r => r.subdevice,
      ),
    );
    for (let n = 0; n < DSP_MAX_SUBDEVICES; n++) if (!used.has(n)) return n;
    throw new DspConflictError(`DSP is already on for ${DSP_MAX_SUBDEVICES} zones, the most one host supports`);
  }

  private async view(instance: Instance, row: DspRow | null): Promise<DspInstanceView> {
    const settings = this.settingsOf(row);
    const enabled = row?.enabled === 1 && row.subdevice !== null;
    return {
      instanceId: instance.id,
      instanceName: instance.name,
      enabled,
      settings,
      subdevice: enabled ? row!.subdevice : null,
      port: enabled ? dspPort(row!.subdevice!) : null,
      latencyMs: dspLatencyMs(settings),
      unitStatus: enabled ? await activeState(this.unit(instance.id)) : 'inactive',
      autoPreampDb: autoPreampDb(settings),
    };
  }

  async get(id: string): Promise<DspInstanceView | null> {
    const instance = snapclientInstanceService.getInstance(id);
    if (!instance) return null;
    return this.view(instance, getDspRow(id));
  }

  /** Writes config and unit; returns which of them changed on disk. */
  private async writeDspFiles(
    instance: Instance,
    settings: DspSettings,
    subdevice: number,
  ): Promise<{ configChanged: boolean; unitChanged: boolean }> {
    const config = configText(instance, settings, subdevice);
    const unit = buildDspServiceContent(instance, subdevice, camillaDspService.binaryPath);
    const [onDiskConfig, onDiskUnit] = await Promise.all([
      readOrNull(dspConfigPath(instance.id)),
      readOrNull(dspUnitPath(instance.id)),
    ]);
    const configChanged = onDiskConfig !== config;
    const unitChanged = onDiskUnit !== unit;
    if (configChanged) {
      await this.runPrivileged(['mkdir', '-p', DSP_CONFIG_DIR]);
      await installPrivilegedFile(dspConfigPath(instance.id), config, { mode: 0o644 });
    }
    if (unitChanged) {
      await installPrivilegedFile(dspUnitPath(instance.id), unit, { mode: 0o644 });
      await daemonReload();
    }
    return { configChanged, unitChanged };
  }

  private async removeDspFiles(id: string): Promise<void> {
    const unit = this.unit(id);
    await systemdControl(unit, 'stop').catch(() => {});
    await systemdControl(unit, 'disable').catch(() => {});
    await this.runPrivileged(['rm', '-f', dspUnitPath(id), dspConfigPath(id)]).catch(err => {
      log.warn({ err }, `Could not remove DSP files for ${id}`);
    });
    await daemonReload().catch(() => {});
  }

  /**
   * Swaps the filters, mixers and pipeline of a running DSP, without touching
   * its files. `devices` is taken from the config it is running, so CamillaDSP
   * never reopens the sound card (it updates the filters in place), and a
   * physical-port DSP keeps the PCM resolved at its last start.
   */
  private async applyLive(instance: Instance, settings: DspSettings, subdevice: number): Promise<void> {
    const port = dspPort(subdevice);
    const text = await sendCommand<string>(port, 'GetConfigJson');
    // "null" while CamillaDSP waits for a config or for its devices.
    const running = JSON.parse(text ?? 'null') as { devices?: unknown } | null;
    if (!running?.devices) throw new CamillaUnavailableError('CamillaDSP is not processing audio');
    const next = buildCamillaConfig(settings, { subdevice, playbackDevice: '', title: instance.name });
    await sendCommand(port, { SetConfigJson: JSON.stringify({ ...next, devices: running.devices }) });
  }

  /**
   * Applies a changed config to a running DSP over the WebSocket, else
   * restarts it. A physical-port DSP runs a copy of the config made at start,
   * which Reload would read again unchanged, so it gets the new config itself.
   */
  private async reloadOrRestart(instance: Instance, settings: DspSettings, subdevice: number): Promise<void> {
    try {
      if (isPhysical(instance)) await this.applyLive(instance, settings, subdevice);
      else await sendCommand(dspPort(subdevice), 'Reload');
    } catch (err) {
      log.info({ err }, 'DSP reload over WebSocket failed; restarting the unit');
      await systemdControl(this.unit(instance.id), 'restart');
    }
  }

  /**
   * Plays a draft on the running DSP without saving it: the stored settings
   * come back on the next restart, or when they are sent here again. The
   * sample rate, chunk size and latency offset of the draft are ignored, as
   * those only change on save. False: no such instance.
   */
  preview(id: string, draft: DspSettings): Promise<boolean> {
    return this.serialize(id, async () => {
      const instance = snapclientInstanceService.getInstance(id);
      if (!instance) return false;
      const row = getDspRow(id);
      if (row?.enabled !== 1 || row.subdevice === null) throw new DspConflictError('DSP is off for this zone');
      const { samplerate, chunksize, latencyOffsetMs } = this.settingsOf(row);
      try {
        await this.applyLive(instance, { ...draft, samplerate, chunksize, latencyOffsetMs }, row.subdevice);
      } catch (err) {
        if (err instanceof CamillaUnavailableError) throw new DspConflictError('DSP is not running');
        if (err instanceof CamillaError) throw new DspConfigRejectedError(err.message);
        throw err;
      }
      return true;
    });
  }

  update(id: string, input: UpdateDspInput): Promise<DspInstanceView | null> {
    return this.serialize(id, () => this.applyUpdate(id, input));
  }

  // Take the same queues as editor saves, in stable order for overlapping rooms.
  saveCalibration(changes: CalibrationChange[]): Promise<void> {
    const ids = [...new Set(changes.map(change => change.id))].sort();
    const lock = (index: number): Promise<void> => index === ids.length
      ? this.applyCalibration(changes)
      : this.serialize(ids[index], () => lock(index + 1));
    return lock(0);
  }

  private async applyCalibration(changes: CalibrationChange[]): Promise<void> {
    const prepared = changes.map(({ id, before, bands, alignment }) => {
      const row = getDspRow(id);
      if (!row?.enabled || !isDeepStrictEqual(this.settingsOf(row), before)) {
        throw new DspConflictError('DSP settings changed. Measure the room again.');
      }
      const settings = structuredClone(before);
      settings.eq.push(...bands);
      if (alignment) {
        for (const channel of settings.channels) {
          channel.delayMs += alignment.delayMs;
          if (channel.delayMs > 500) throw new DspConflictError('Channel delay exceeds 500 ms.');
          if (alignment.flip) channel.invert = !channel.invert;
        }
        if (alignment.allpass) {
          settings.eq.push({ ...alignment.allpass, enabled: true, type: 'allpass', gain: 0 });
        }
      }
      if (settings.eq.length > DSP_MAX_EQ_BANDS) throw new DspConflictError('Not enough free EQ bands.');
      // Preserve measured balance. Recalculating the automatic preamp after
      // removing a peak could otherwise raise this output above the others.
      if (bands.length && before.preampMode === 'auto' && autoPreampDb(before) !== autoPreampDb(settings)) {
        settings.preampMode = 'manual';
        settings.preampDb = autoPreampDb(before);
        if (settings.preampDb < -40) throw new DspConflictError('Preamp outside the manual range.');
      }
      return { id, before, settings, changed: !isDeepStrictEqual(settings, before) };
    });
    const attempted: typeof prepared = [];
    try {
      for (const change of prepared) {
        if (!change.changed) continue;
        attempted.push(change);
        const result = await this.applyUpdate(change.id, { enabled: true, settings: change.settings });
        if (!result) throw new DspConflictError('An output was removed during calibration.');
      }
    } catch (err) {
      // applyUpdate can fail after writing the row but before reloading the DSP.
      const failed: string[] = [];
      for (const change of attempted.reverse()) {
        const row = getDspRow(change.id);
        if (!row?.enabled || !isDeepStrictEqual(this.settingsOf(row), change.settings)) continue;
        try {
          await this.applyUpdate(change.id, { enabled: true, settings: change.before });
        } catch {
          failed.push(snapclientInstanceService.getInstance(change.id)?.name ?? change.id);
        }
      }
      if (failed.length) throw new DspConflictError('Check DSP recovery for ' + failed.join(', '));
      throw err;
    }
  }

  private async applyUpdate(id: string, input: UpdateDspInput): Promise<DspInstanceView | null> {
    const instance = snapclientInstanceService.getInstance(id);
    if (!instance) return null;
    const row = getDspRow(id);
    const wasEnabled = row?.enabled === 1 && row.subdevice !== null;
    const previous = this.settingsOf(row);
    const settings = input.settings;

    if (!input.enabled) {
      this.saveRow(id, false, null, settings);
      if (wasEnabled) {
        await this.removeDspFiles(id);
        await snapclientInstanceService.applyRouting(id);
      }
      return this.view(instance, getDspRow(id));
    }

    if (!(await camillaDspService.isInstalled())) throw new DspConflictError('Install CamillaDSP first');
    if (!(await camillaDspService.isLoopbackLoaded())) {
      throw new DspConflictError(
        'The ALSA loopback is not loaded. Reboot, or run the CamillaDSP install again, then try again.',
      );
    }

    const subdevice = wasEnabled ? row!.subdevice! : this.allocateSubdevice();
    const check = await camillaDspService.checkConfig(configText(instance, settings, subdevice, true));
    if (!check.ok) throw new DspConfigRejectedError(check.error);

    this.saveRow(id, true, subdevice, settings);
    await this.writeDspFiles(instance, settings, subdevice);
    const unit = this.unit(id);

    if (!wasEnabled) {
      await systemdControl(unit, 'enable').catch(() => {});
      try {
        await systemdControl(unit, 'start');
      } catch (err) {
        // Leave the zone as it was (DSP off, snapclient on the card) rather
        // than marked on with nothing playing; the settings are kept.
        await this.removeDspFiles(id);
        this.saveRow(id, false, null, settings);
        throw err;
      }
      await snapclientInstanceService.applyRouting(id);
      return this.view(instance, getDspRow(id));
    }

    const deviceChanged = previous.samplerate !== settings.samplerate || previous.chunksize !== settings.chunksize;
    const routeChanged = deviceChanged || dspLatencyMs(previous) !== dspLatencyMs(settings);
    if (deviceChanged) await systemdControl(unit, 'restart');
    else await this.reloadOrRestart(instance, settings, subdevice);
    if (routeChanged) await snapclientInstanceService.applyRouting(id);
    return this.view(instance, getDspRow(id));
  }

  /** Called before an instance is deleted. */
  async onInstanceDeleted(id: string): Promise<void> {
    const row = getDspRow(id);
    if (!row) return;
    if (row.enabled === 1) await this.removeDspFiles(id);
    db.prepare('DELETE FROM dsp_settings WHERE instance_id = ?').run(id);
  }

  /** Called after an instance was started, stopped, restarted, enabled or disabled. */
  async onInstanceControlled(id: string, action: SystemdAction): Promise<void> {
    if (!dspRouteFor(id)) return;
    await systemdControl(this.unit(id), action).catch(err => {
      log.warn({ err }, `Could not ${action} the DSP of instance ${id}`);
    });
  }

  /** Called after an instance's name or sound card changed. */
  async onInstanceUpdated(id: string): Promise<void> {
    const instance = snapclientInstanceService.getInstance(id);
    const row = getDspRow(id);
    if (!instance || !row || row.enabled !== 1 || row.subdevice === null) return;
    const { configChanged, unitChanged } = await this.writeDspFiles(instance, this.settingsOf(row), row.subdevice);
    if (configChanged || unitChanged) {
      await systemdControl(this.unit(id), 'restart').catch(err => {
        log.warn({ err }, `Could not restart the DSP of instance ${id}`);
      });
    }
  }

  /** DSP state per instance id, for the instance list. */
  async summaries(ids: string[]): Promise<Record<string, SnapclientDspSummary>> {
    const out: Record<string, SnapclientDspSummary> = {};
    for (const id of ids) {
      const route = dspRouteFor(id);
      out[id] = route
        ? { enabled: true, status: await activeState(this.unit(id)).catch(() => 'unknown') }
        : { enabled: false, status: 'disabled' };
    }
    return out;
  }

  /** start/stop/restart of the DSP unit. False: no such instance. */
  async control(id: string, action: DspActionName): Promise<boolean> {
    if (!snapclientInstanceService.getInstance(id)) return false;
    if (!dspRouteFor(id)) throw new DspConflictError('DSP is off for this zone');
    await systemdControl(this.unit(id), action);
    return true;
  }

  async getLogs(id: string): Promise<string | null> {
    if (!snapclientInstanceService.getInstance(id)) return null;
    return systemdLogs(this.unit(id), 100);
  }

  async getLive(id: string): Promise<DspLiveState | null> {
    if (!snapclientInstanceService.getInstance(id)) return null;
    const route = dspRouteFor(id);
    if (!route) {
      return { running: false, state: null, volumeDb: null, mute: null, processingLoad: null, clippedSamples: null };
    }
    return readLiveState(dspPort(route.subdevice));
  }

  private async command(id: string, command: Record<string, unknown>): Promise<boolean> {
    if (!snapclientInstanceService.getInstance(id)) return false;
    const route = dspRouteFor(id);
    if (!route) throw new DspConflictError('DSP is off for this zone');
    try {
      await sendCommand(dspPort(route.subdevice), command);
    } catch (err) {
      if (err instanceof CamillaUnavailableError) throw new DspConflictError('DSP is not running');
      throw err;
    }
    return true;
  }

  setVolume(id: string, volumeDb: number): Promise<boolean> {
    return this.command(id, { SetVolume: volumeDb });
  }

  setMute(id: string, mute: boolean): Promise<boolean> {
    return this.command(id, { SetMute: mute });
  }

  /** A level stream for the editor's meters; null when there is no such instance. */
  levelStream(id: string): LevelStream | null {
    if (!snapclientInstanceService.getInstance(id)) return null;
    const route = dspRouteFor(id);
    if (!route) throw new DspConflictError('DSP is off for this zone');
    return new LevelStream(dspPort(route.subdevice));
  }

  previewResponse(settings: DspSettings): ResponseResult {
    return computeResponse(settings);
  }

  /**
   * Startup: makes every enabled DSP's config, unit and snapclient env match
   * what this version generates (e.g. after an upgrade), restarting only the
   * units whose files changed. Never throws.
   */
  async reconcile(): Promise<void> {
    const rows = db.prepare('SELECT * FROM dsp_settings WHERE enabled = 1 AND subdevice IS NOT NULL').all() as DspRow[];
    for (const row of rows) {
      try {
        const instance = snapclientInstanceService.getInstance(row.instance_id);
        if (!instance) {
          db.prepare('DELETE FROM dsp_settings WHERE instance_id = ?').run(row.instance_id);
          continue;
        }
        const { configChanged, unitChanged } = await this.writeDspFiles(instance, this.settingsOf(row), row.subdevice!);
        if (configChanged || unitChanged) {
          await systemdControl(this.unit(instance.id), 'restart').catch(() => {});
        }
        const env = await readOrNull(envFilePath(instance.id));
        if (env !== buildEnvContent(instance, dspRouteFor(instance.id))) {
          await snapclientInstanceService.applyRouting(instance.id);
        }
      } catch (err) {
        log.error({ err }, `Could not reconcile the DSP of instance ${row.instance_id}`);
      }
    }
  }

  /** After a CamillaDSP update: restart every enabled DSP onto the new binary. */
  async restartAllEnabled(): Promise<void> {
    const rows = db.prepare('SELECT instance_id FROM dsp_settings WHERE enabled = 1').all() as { instance_id: string }[];
    for (const { instance_id } of rows) {
      await systemdControl(this.unit(instance_id), 'restart').catch(err => {
        log.warn({ err }, `Could not restart the DSP of instance ${instance_id}`);
      });
    }
  }

  // ── presets ─────────────────────────────────────────────────────────────

  listPresets(): DspPreset[] {
    return (db.prepare('SELECT * FROM dsp_presets ORDER BY name COLLATE NOCASE').all() as PresetRow[]).map(toPreset);
  }

  private nameTaken(name: string, exceptId?: string): boolean {
    const row = db.prepare('SELECT id FROM dsp_presets WHERE name = ? COLLATE NOCASE').get(name) as { id: string } | undefined;
    return !!row && row.id !== exceptId;
  }

  createPreset(name: string, settings: DspPresetSettings): DspPreset {
    if (this.nameTaken(name)) throw new DspConflictError(`A preset named "${name}" already exists`);
    const id = randomUUID();
    db.prepare('INSERT INTO dsp_presets (id, name, settings) VALUES (?, ?, ?)').run(id, name, JSON.stringify(settings));
    return toPreset(db.prepare('SELECT * FROM dsp_presets WHERE id = ?').get(id) as PresetRow);
  }

  updatePreset(id: string, name: string, settings: DspPresetSettings): DspPreset | null {
    if (!db.prepare('SELECT id FROM dsp_presets WHERE id = ?').get(id)) return null;
    if (this.nameTaken(name, id)) throw new DspConflictError(`A preset named "${name}" already exists`);
    db.prepare('UPDATE dsp_presets SET name = ?, settings = ? WHERE id = ?').run(name, JSON.stringify(settings), id);
    return toPreset(db.prepare('SELECT * FROM dsp_presets WHERE id = ?').get(id) as PresetRow);
  }

  deletePreset(id: string): boolean {
    return db.prepare('DELETE FROM dsp_presets WHERE id = ?').run(id).changes > 0;
  }
}

export const dspService = new DspService();
