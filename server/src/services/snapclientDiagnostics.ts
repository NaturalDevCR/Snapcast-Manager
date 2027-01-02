// Read-only view of who uses each zone's ALSA output right now. Reads
// /proc/asound/card<N>/pcm<D>p/sub*/{status,hw_params} and
// /proc/<pid>/{comm,cgroup}; runs no command and changes nothing.
//
// `root` is '/' in production and a FakeAlsa tree in tests.
import { promises as fs } from 'fs';
import * as path from 'path';
import { cardNumberForId, cardNumberForPath, portLabel } from './snapclientOutputs';

export interface ZoneInput {
  id: string;
  name: string;
  host: string;
  port: number;
  soundcard: string;
  hostId: string | null;
  instanceNum: number;
  outputPath: string | null;
  outputDev: number | null;
  /** systemd ActiveState of the instance's unit. */
  status: string;
}

export interface PcmStream {
  format: string | null;
  rate: number | null;
  channels: number | null;
}

export interface PcmHolder {
  pid: number | null;
  process: string | null;
  instanceId: string | null;
  instanceName: string | null;
}

export type ZoneState = 'playing' | 'idle' | 'stopped' | 'missing' | 'unverifiable';

export type ZoneWarning =
  | { kind: 'shared-pcm'; pcm: string; others: { id: string; name: string }[] }
  | { kind: 'foreign-holder'; pid: number; process: string | null; instanceName: string | null }
  | { kind: 'duplicate-client'; hostId: string; instanceNum: number; server: string; others: { id: string; name: string }[] };

export interface ZoneDiagnosis {
  id: string;
  name: string;
  /** by-path link for physical zones, the ALSA name for legacy ones. */
  savedOutput: string;
  outputPort: string | null;
  outputDev: number | null;
  /** hw:<card>,<dev> right now, or null when missing / unverifiable. */
  pcm: string | null;
  serviceState: string;
  snapclientPid: number | null;
  /** null when the PCM is closed. */
  holder: PcmHolder | null;
  stream: PcmStream | null;
  state: ZoneState;
  warnings: ZoneWarning[];
}

export function parsePcmStatus(text: string): { open: boolean; ownerPid: number | null } {
  const t = text.trim();
  if (t === '' || t === 'closed') return { open: false, ownerPid: null };
  const m = /^owner_pid\s*:\s*(\d+)/m.exec(t);
  return { open: true, ownerPid: m ? parseInt(m[1], 10) : null };
}

export function parseHwParams(text: string): PcmStream | null {
  const t = text.trim();
  if (t === '' || t === 'closed') return null;
  const rate = /^rate:\s*(\d+)/m.exec(t);
  const channels = /^channels:\s*(\d+)/m.exec(t);
  return {
    format: /^format:\s*(\S+)/m.exec(t)?.[1] ?? null,
    rate: rate ? parseInt(rate[1], 10) : null,
    channels: channels ? parseInt(channels[1], 10) : null,
  };
}

// With DSP on, CamillaDSP holds the card from the zone's own `-dsp` unit.
const UNIT_IN_CGROUP = /\/snapclient-manager-([A-Za-z0-9_-]+?)(?:-dsp)?\.service(?:\/|$)/m;

/** Instance id when the cgroup belongs to one of our units (launcher children included). */
export function instanceIdFromCgroup(text: string): string | null {
  return UNIT_IN_CGROUP.exec(text)?.[1] ?? null;
}

async function readText(p: string): Promise<string | null> {
  try {
    return await fs.readFile(p, 'utf8');
  } catch {
    return null;
  }
}

/** snapclient processes of our units, by instance id. */
async function snapclientPids(root: string): Promise<Map<string, number>> {
  const pids = new Map<string, number>();
  let entries: string[];
  try {
    entries = await fs.readdir(path.join(root, 'proc'));
  } catch {
    return pids;
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const comm = await readText(path.join(root, 'proc', entry, 'comm'));
    if (comm?.trim() !== 'snapclient') continue;
    const cgroup = await readText(path.join(root, 'proc', entry, 'cgroup'));
    const id = cgroup ? instanceIdFromCgroup(cgroup) : null;
    if (id && !pids.has(id)) pids.set(id, parseInt(entry, 10));
  }
  return pids;
}

/** hw:/plughw: names: hw:CARD=<id>,DEV=<n>, hw:<id>,<n>, hw:<n>,<n>. Group 1 is the card id or number. */
export const HW_NAME = /^(?:plug)?hw:(?:CARD=)?([^,]+),(?:DEV=)?(\d+)$/;

type Resolved = { card: number; dev: number } | null | 'unverifiable';

async function resolveZone(z: ZoneInput, root: string): Promise<Resolved> {
  if (z.outputPath !== null && z.outputDev !== null) {
    const card = await cardNumberForPath(z.outputPath, root);
    return card === null ? null : { card, dev: z.outputDev };
  }
  const m = HW_NAME.exec(z.soundcard);
  if (!m) return 'unverifiable';
  const card = /^\d+$/.test(m[1]) ? parseInt(m[1], 10) : await cardNumberForId(m[1], root);
  return card === null ? null : { card, dev: parseInt(m[2], 10) };
}

async function pcmUsage(root: string, card: number, dev: number): Promise<{ ownerPid: number | null; stream: PcmStream | null } | null> {
  const dir = path.join(root, 'proc/asound', `card${card}`, `pcm${dev}p`);
  let subs: string[];
  try {
    subs = (await fs.readdir(dir)).filter(s => /^sub\d+$/.test(s)).sort();
  } catch {
    return null;
  }
  for (const sub of subs) {
    const status = await readText(path.join(dir, sub, 'status'));
    if (status === null) continue;
    const s = parsePcmStatus(status);
    if (!s.open) continue;
    const hw = await readText(path.join(dir, sub, 'hw_params'));
    return { ownerPid: s.ownerPid, stream: hw === null ? null : parseHwParams(hw) };
  }
  return null;
}

async function describeHolder(root: string, pid: number | null, names: Map<string, string>): Promise<PcmHolder> {
  if (pid === null) return { pid: null, process: null, instanceId: null, instanceName: null };
  const comm = await readText(path.join(root, 'proc', String(pid), 'comm'));
  const cgroup = await readText(path.join(root, 'proc', String(pid), 'cgroup'));
  const instanceId = cgroup ? instanceIdFromCgroup(cgroup) : null;
  return {
    pid,
    process: comm?.trim() || null,
    instanceId,
    instanceName: instanceId ? names.get(instanceId) ?? null : null,
  };
}

function clientKey(z: ZoneInput): string {
  return `${z.host}:${z.port}|${z.hostId || z.id}|${z.instanceNum}`;
}

function zoneState(z: ZoneInput, r: Resolved, holder: PcmHolder | null): ZoneState {
  if (r === 'unverifiable') return 'unverifiable';
  if (r === null) return 'missing';
  if (z.status !== 'active') return 'stopped';
  // No owner_pid in status: open while our unit runs, treat as ours.
  if (holder && (holder.instanceId === z.id || holder.pid === null)) return 'playing';
  return 'idle';
}

export async function diagnoseZones(zones: ZoneInput[], root = '/'): Promise<ZoneDiagnosis[]> {
  const pids = await snapclientPids(root);
  const names = new Map(zones.map(z => [z.id, z.name]));
  const resolved = await Promise.all(zones.map(z => resolveZone(z, root)));
  const pcms = resolved.map(r => (r && r !== 'unverifiable' ? `hw:${r.card},${r.dev}` : null));

  const result: ZoneDiagnosis[] = [];
  for (let i = 0; i < zones.length; i++) {
    const z = zones[i];
    const r = resolved[i];
    const pcm = pcms[i];

    let holder: PcmHolder | null = null;
    let stream: PcmStream | null = null;
    if (r && r !== 'unverifiable') {
      const usage = await pcmUsage(root, r.card, r.dev);
      if (usage) {
        holder = await describeHolder(root, usage.ownerPid, names);
        stream = usage.stream;
      }
    }

    const warnings: ZoneWarning[] = [];
    if (pcm) {
      const others = zones.filter((_, j) => j !== i && pcms[j] === pcm).map(o => ({ id: o.id, name: o.name }));
      if (others.length) warnings.push({ kind: 'shared-pcm', pcm, others });
    }
    if (holder && holder.pid !== null && holder.instanceId !== z.id) {
      warnings.push({ kind: 'foreign-holder', pid: holder.pid, process: holder.process, instanceName: holder.instanceName });
    }
    const key = clientKey(z);
    const dups = zones.filter(o => o.id !== z.id && clientKey(o) === key).map(o => ({ id: o.id, name: o.name }));
    if (dups.length) {
      warnings.push({ kind: 'duplicate-client', hostId: z.hostId || z.id, instanceNum: z.instanceNum, server: `${z.host}:${z.port}`, others: dups });
    }

    const physical = z.outputPath !== null && z.outputDev !== null;
    result.push({
      id: z.id,
      name: z.name,
      savedOutput: physical ? z.outputPath! : z.soundcard,
      outputPort: physical ? portLabel(z.outputPath!) : null,
      outputDev: physical ? z.outputDev : null,
      pcm,
      serviceState: z.status,
      snapclientPid: pids.get(z.id) ?? null,
      holder,
      stream,
      state: zoneState(z, r, holder),
      warnings,
    });
  }
  return result;
}
