// How a snapclient instance's audio leaves the snapclient: straight to its
// card, or into its DSP's loopback substream. Read from the database so
// services/snapclientInstances.ts can build env files without depending on
// services/dsp.ts (which itself depends on snapclientInstances.ts).

import db from '../database';
import { logger } from '../logger';
import type { DspSettings } from '@shared/dsp';
import { defaultDspSettings } from './defaults';
import { dspSettingsSchema } from './schema';
import { dspLatencyMs } from './config';

const log = logger.child({ component: 'dsp' });

export interface DspRoute {
  subdevice: number;
  samplerate: number;
  latencyMs: number;
}

export interface DspRow {
  instance_id: string;
  enabled: number;
  subdevice: number | null;
  settings: string;
}

export function getDspRow(instanceId: string): DspRow | null {
  const row = db.prepare('SELECT * FROM dsp_settings WHERE instance_id = ?').get(instanceId) as DspRow | undefined;
  return row ?? null;
}

/**
 * Stored settings, filled up with today's defaults so a row written by an
 * older version still validates. An unreadable row falls back to defaults.
 */
export function parseStoredSettings(json: string | null | undefined): DspSettings {
  const defaults = defaultDspSettings();
  if (!json) return defaults;
  try {
    const merged = { ...defaults, ...JSON.parse(json) };
    const parsed = dspSettingsSchema.safeParse(merged);
    if (parsed.success) return parsed.data;
    log.warn({ issues: parsed.error.issues }, 'Stored DSP settings are invalid; using defaults');
  } catch (err) {
    log.warn({ err }, 'Stored DSP settings are not valid JSON; using defaults');
  }
  return defaults;
}

/** The loopback route for an instance with DSP on, or null when it plays directly. */
export function dspRouteFor(instanceId: string): DspRoute | null {
  const row = getDspRow(instanceId);
  if (!row || row.enabled !== 1 || row.subdevice === null) return null;
  const settings = parseStoredSettings(row.settings);
  return { subdevice: row.subdevice, samplerate: settings.samplerate, latencyMs: dspLatencyMs(settings) };
}
