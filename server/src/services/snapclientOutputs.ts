// snapclientOutputs.ts -- physical ALSA outputs for snapclient instances.
//
// ALSA card numbers and IDs (A, A_1, ...) follow detection order, so
// identical USB DACs can swap after a reboot. A port under
// /dev/snd/by-path stays the same. This module lists those ports and reads
// what server/scripts/snapclient-launch.sh resolved them to. The launcher
// is the only code that decides which PCM snapclient (and the test tone)
// use; listing here is for display and validation.
import { promises as fs } from 'fs';
import * as path from 'path';
import type { SilentUsbAudio } from '@shared/snapclientInstances';

export const LAUNCHER_PATH = path.join(__dirname, '../../scripts/snapclient-launch.sh');
export const LAUNCH_STATE_DIR = '/run/snapclient-manager';

export interface PhysicalOutput {
  path: string;
  port: string;
  cardNumber: number;
  cardId: string;
  cardName: string;
  device: number;
  deviceName: string;
  pcm: string;
}

export type LaunchStatus = 'running' | 'exited' | 'missing' | 'invalid' | 'not-playback' | 'lost';
const LAUNCH_STATUSES: LaunchStatus[] = ['running', 'exited', 'missing', 'invalid', 'not-playback', 'lost'];

export interface LastStart {
  status: LaunchStatus;
  path: string;
  port: string;
  dev: number | null;
  pcm: string | null;
  at: string | null;
}

const NON_OUTPUT = /hdmi|displayport|vc4[.\-_]?hdmi|mai\s*pcm|s\/pdif|spdif|iec958|digital\s+output/i;

/** True for real audio outputs (not HDMI/SPDIF/DisplayPort). */
export function isAudioOutputDevice(cardName: string, deviceName: string): boolean {
  return !NON_OUTPUT.test(cardName) && !NON_OUTPUT.test(deviceName);
}

/** A plain link name under /dev/snd/by-path: no slashes, no traversal. */
export function isValidOutputPath(p: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9:._+-]*$/.test(p) && !p.includes('..');
}

/** udev names one USB port twice (-usb- and -usbv2-); store the -usb- one. */
export function canonicalOutputPath(p: string): string {
  return p.replace('-usbv2-', '-usb-');
}

function twinPath(p: string): string | null {
  if (p.includes('-usbv2-')) return p.replace('-usbv2-', '-usb-');
  if (p.includes('-usb-')) return p.replace('-usb-', '-usbv2-');
  return null;
}

export function portLabel(p: string): string {
  const usb = /-usb(?:v2)?-\d+:([\d.]+):/.exec(p);
  if (usb) return `USB ${usb[1]}`;
  const pci = /^pci-[0-9a-f]{4}:([0-9a-f]{2}:[0-9a-f]{2}\.[0-9a-f])$/i.exec(p);
  if (pci) return `PCI ${pci[1]}`;
  return p;
}

export function parseCards(text: string): Map<number, { id: string; name: string }> {
  const cards = new Map<number, { id: string; name: string }>();
  const re = /^\s*(\d+)\s+\[(\S+)\s*\]\s*:\s*\S+\s+-\s*(.+)$/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    cards.set(parseInt(m[1], 10), { id: m[2].trim(), name: m[3].trim() });
  }
  return cards;
}

function byPathDir(root: string): string {
  return path.join(root, 'dev/snd/by-path');
}

function asoundDir(root: string): string {
  return path.join(root, 'proc/asound');
}

async function linkCard(linkPath: string): Promise<number | null> {
  try {
    const target = await fs.readlink(linkPath);
    const m = /^controlC(\d+)$/.exec(path.basename(target));
    return m ? parseInt(m[1], 10) : null;
  } catch {
    return null;
  }
}

/** Current card number of a port (tries its usb/usbv2 twin too). */
export async function cardNumberForPath(p: string, root = '/'): Promise<number | null> {
  if (!isValidOutputPath(p)) return null;
  for (const name of [p, twinPath(p)]) {
    if (!name) continue;
    const n = await linkCard(path.join(byPathDir(root), name));
    if (n !== null) return n;
  }
  return null;
}

/** By-path port label of a card (`USB 1.2`, `PCI 00:0e.0`), or null. */
export async function portLabelForCard(card: number, root = '/'): Promise<string | null> {
  let names: string[];
  try {
    names = await fs.readdir(byPathDir(root));
  } catch {
    return null;
  }
  for (const name of names.sort()) {
    if (!isValidOutputPath(name)) continue;
    if ((await linkCard(path.join(byPathDir(root), name))) === card) return portLabel(canonicalOutputPath(name));
  }
  return null;
}

async function readCards(root: string): Promise<Map<number, { id: string; name: string }>> {
  try {
    return parseCards(await fs.readFile(path.join(asoundDir(root), 'cards'), 'utf8'));
  } catch {
    return new Map();
  }
}

/** Current card number of an ALSA card ID (legacy `hw:CARD=<id>` rows). */
export async function cardNumberForId(cardId: string, root = '/'): Promise<number | null> {
  for (const [n, card] of await readCards(root)) {
    if (card.id === cardId) return n;
  }
  return null;
}

async function playbackPcms(root: string, card: number): Promise<{ device: number; name: string }[]> {
  const dir = path.join(asoundDir(root), `card${card}`);
  let entries: string[];
  try {
    entries = await fs.readdir(dir);
  } catch {
    return [];
  }
  const pcms: { device: number; name: string }[] = [];
  for (const entry of entries) {
    const m = /^pcm(\d+)p$/.exec(entry);
    if (!m) continue;
    try {
      const info = await fs.readFile(path.join(dir, entry, 'info'), 'utf8');
      if (!/^stream: PLAYBACK$/m.test(info)) continue;
      const name = /^name: (.*)$/m.exec(info)?.[1]?.trim() ?? '';
      pcms.push({ device: parseInt(m[1], 10), name });
    } catch {
      // PCM vanished while listing
    }
  }
  return pcms.sort((a, b) => a.device - b.device);
}

/** Every playback PCM reachable through /dev/snd/by-path, one entry per port. */
export async function listPhysicalOutputs(root = '/'): Promise<PhysicalOutput[]> {
  let names: string[];
  try {
    names = await fs.readdir(byPathDir(root));
  } catch {
    return [];
  }

  // card number -> chosen link name (the -usb- twin wins over -usbv2-)
  const byCard = new Map<number, string>();
  for (const name of names.sort()) {
    if (!isValidOutputPath(name)) continue;
    const card = await linkCard(path.join(byPathDir(root), name));
    if (card === null) continue;
    const current = byCard.get(card);
    if (current === undefined || (current.includes('-usbv2-') && !name.includes('-usbv2-'))) {
      byCard.set(card, name);
    }
  }

  const cards = await readCards(root);
  const outputs: PhysicalOutput[] = [];
  for (const [cardNumber, linkName] of byCard) {
    const card = cards.get(cardNumber);
    if (!card) continue;
    for (const pcm of await playbackPcms(root, cardNumber)) {
      if (!isAudioOutputDevice(card.name, pcm.name)) continue;
      outputs.push({
        path: linkName,
        port: portLabel(linkName),
        cardNumber,
        cardId: card.id,
        cardName: card.name,
        device: pcm.device,
        deviceName: pcm.name,
        pcm: `hw:${cardNumber},${pcm.device}`,
      });
    }
  }
  return outputs.sort((a, b) => a.path.localeCompare(b.path) || a.device - b.device);
}

// Adapters that hide their audio interfaces until something is plugged
// into the jack. Without a plug they enumerate as HID only.
const JACK_SENSING_ADAPTERS = new Set(['05ac:110a']);
const USB_AUDIO_CLASS = '01';

async function readSysValue(file: string): Promise<string | null> {
  try {
    return (await fs.readFile(file, 'utf8')).trim();
  } catch {
    return null;
  }
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * USB audio devices that are connected but have no ALSA card, so
 * listPhysicalOutputs() cannot show them. Read-only, from sysfs.
 */
export async function listSilentUsbAudio(root = '/'): Promise<SilentUsbAudio[]> {
  const dir = path.join(root, 'sys/bus/usb/devices');
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch {
    return [];
  }
  const found: SilentUsbAudio[] = [];
  // Devices are <bus>-<port path>; interfaces add :<config>.<iface>.
  for (const name of names.filter(n => /^\d+-[\d.]+$/.test(n)).sort()) {
    const vendor = await readSysValue(path.join(dir, name, 'idVendor'));
    const productId = await readSysValue(path.join(dir, name, 'idProduct'));
    if (!vendor || !productId) continue;
    let hasAudio = false;
    let hasCard = false;
    for (const iface of names.filter(n => n.startsWith(`${name}:`))) {
      if ((await readSysValue(path.join(dir, iface, 'bInterfaceClass'))) !== USB_AUDIO_CLASS) continue;
      hasAudio = true;
      if (await exists(path.join(dir, iface, 'sound'))) hasCard = true;
    }
    let reason: SilentUsbAudio['reason'] | null = null;
    if (!hasAudio && JACK_SENSING_ADAPTERS.has(`${vendor}:${productId}`)) reason = 'no-plug';
    else if (hasAudio && !hasCard) reason = 'no-driver';
    if (!reason) continue;
    found.push({
      port: `USB ${name.slice(name.indexOf('-') + 1)}`,
      product: (await readSysValue(path.join(dir, name, 'product'))) || `${vendor}:${productId}`,
      reason,
    });
  }
  return found;
}

export function parseLaunchState(text: string): LastStart | null {
  const fields = new Map<string, string>();
  for (const line of text.split('\n')) {
    const i = line.indexOf('=');
    if (i > 0) fields.set(line.slice(0, i), line.slice(i + 1).trim());
  }
  const status = fields.get('status') as LaunchStatus | undefined;
  const p = fields.get('path');
  if (!status || !LAUNCH_STATUSES.includes(status) || p === undefined) return null;
  const dev = fields.get('dev');
  return {
    status,
    path: p,
    port: portLabel(p),
    dev: dev && /^\d+$/.test(dev) ? parseInt(dev, 10) : null,
    pcm: fields.get('pcm') || null,
    at: fields.get('at') || null,
  };
}

/** What the launcher wrote on the instance's last start, or null. */
export async function readLaunchState(id: string, dir = LAUNCH_STATE_DIR): Promise<LastStart | null> {
  if (!/^[A-Za-z0-9-]+$/.test(id)) return null;
  try {
    return parseLaunchState(await fs.readFile(path.join(dir, id, 'state'), 'utf8'));
  } catch {
    return null;
  }
}

export const TONE = {
  frequency: 700,
  seconds: 1,
  sampleRate: 48000,
  channels: 2,
  peakDbfs: -24,
  fadeSeconds: 0.02,
} as const;

/** Short, quiet 700 Hz test tone as raw S16_LE stereo PCM. */
export function buildToneSamples(): Buffer {
  const frames = TONE.sampleRate * TONE.seconds;
  const fade = Math.round(TONE.sampleRate * TONE.fadeSeconds);
  const peak = 32767 * 10 ** (TONE.peakDbfs / 20);
  const buf = Buffer.alloc(frames * TONE.channels * 2);
  for (let i = 0; i < frames; i++) {
    const envelope = Math.min(1, i / fade, (frames - 1 - i) / fade);
    const value = Math.round(peak * envelope * Math.sin((2 * Math.PI * TONE.frequency * i) / TONE.sampleRate));
    for (let c = 0; c < TONE.channels; c++) {
      buf.writeInt16LE(value, (i * TONE.channels + c) * 2);
    }
  }
  return buf;
}

export type OutputMode = 'stereo' | 'mono' | 'balanced';
export const OUTPUT_MODES: readonly OutputMode[] = ['stereo', 'mono', 'balanced'];

export function isOutputMode(v: unknown): v is OutputMode {
  return typeof v === 'string' && (OUTPUT_MODES as readonly string[]).includes(v);
}

/** Read by alsa-lib on every open (alsa.conf loads /etc/alsa/conf.d). */
export const ALSA_CONF_PATH = '/etc/alsa/conf.d/60-snapcast-manager.conf';

// route: ttable.<input channel>.<output channel> <gain>. Each output gets
// half of L plus half of R, so a stereo mix never clips. The outer plug
// converts whatever snapclient sends to the two channels route expects;
// the inner one converts to a format the DAC takes.
function routedPcm(name: string, right: '0.5' | '-0.5', comment: string): string {
  return `# ${comment}
pcm.${name} {
\t@args [ CARD DEV ]
\t@args.CARD { type string }
\t@args.DEV { type integer default 0 }
\ttype plug
\tslave.pcm {
\t\ttype route
\t\tslave {
\t\t\tpcm {
\t\t\t\ttype plug
\t\t\t\tslave.pcm {
\t\t\t\t\ttype hw
\t\t\t\t\tcard $CARD
\t\t\t\t\tdevice $DEV
\t\t\t\t}
\t\t\t}
\t\t\tchannels 2
\t\t}
\t\tttable.0.0 0.5
\t\tttable.1.0 0.5
\t\tttable.0.1 ${right}
\t\tttable.1.1 ${right}
\t}
}
`;
}

export const ALSA_CONF = `# Generated by Snapcast Manager; rewritten when an instance uses these.
# Output modes of snapclient instances, opened as <name>:CARD=<card>,DEV=<dev>.

${routedPcm('snapmgr_mono', '0.5', 'L+R on both channels, for a cable that carries only one of them.')}
${routedPcm('snapmgr_balanced', '-0.5', 'L+R on the left and the same signal inverted on the right, for a balanced input.')}`;

const HW_PCM = /^(?:plug)?hw:(?:CARD=)?([A-Za-z0-9_]+),(?:DEV=)?(\d+)$/;

/**
 * The ALSA PCM that plays `pcm` (hw:N,D or hw:CARD=X,DEV=D) in `mode`, or
 * null when `pcm` is not a plain card/device name (e.g. `default`).
 */
export function pcmForMode(pcm: string, mode: OutputMode): string | null {
  if (mode === 'stereo') return pcm;
  const m = HW_PCM.exec(pcm);
  return m ? `snapmgr_${mode}:CARD=${m[1]},DEV=${m[2]}` : null;
}
