// alsaMixer.ts -- the ALSA mixer page: every playback control of every
// sound card, like alsamixer's playback view.
//
// Reads with `amixer -D hw:CARD=<id> scontents` (one call per card) and
// writes with `amixer ... sset '<name>',<index> ...`, always as argv. A write
// is only accepted for a control the card lists right now, with the
// capability it needs. `alsactl store` runs once after the last change so
// settings survive a reboot. See
// docs/superpowers/specs/2026-12-03-alsa-mixer-design.md.
import { promises as fs } from 'fs';
import type { MixerCard, MixerChange, MixerChannel, MixerControl } from '@shared/alsaMixer';
import { logger } from '../logger';
import { needsSudo, run } from '../platform/exec';
import { parseCards, portLabelForCard } from './snapclientOutputs';

const log = logger.child({ module: 'alsaMixer' });

export class MixerError extends Error {
  constructor(message: string, public readonly status: 400 | 404) {
    super(message);
    this.name = 'MixerError';
  }
}

const CARD_ID = /^[A-Za-z0-9_-]+$/;
const HEADER = /^Simple mixer control '(.*)',(\d+)$/;
// "  Front Left: Playback 103 [86%] [-17.00dB] [on]" or "  Mono: Playback [on]".
// Common (non-playback) volumes omit the word Playback.
const CHANNEL = /^\s+([^:]+):\s+(?:Playback\s+)?(?:(-?\d+)\s+)?(.*)$/;

interface Block {
  name: string;
  index: number;
  caps: Set<string>;
  min: number;
  max: number;
  items: string[];
  current: string | null;
  lines: string[];
}

function toControl(b: Block): MixerControl | null {
  const hasVolume = b.caps.has('pvolume') || b.caps.has('volume');
  const hasSwitch = b.caps.has('pswitch') || b.caps.has('switch');
  const hasEnum = b.caps.has('enum');
  if (!hasVolume && !hasSwitch && !hasEnum) return null;

  const volumeChannels: MixerChannel[] = [];
  const switchChannels: { name: string; on: boolean }[] = [];
  for (const line of b.lines) {
    if (/:\s+Capture\b/.test(line)) continue;
    const m = CHANNEL.exec(line);
    if (!m) continue;
    const name = m[1]!.trim();
    const rest = m[3] ?? '';
    const percent = /\[(\d+)%\]/.exec(rest);
    if (hasVolume && m[2] !== undefined && percent) {
      const db = /\[(-?\d+(?:\.\d+)?)dB\]/.exec(rest);
      volumeChannels.push({ name, value: parseInt(m[2], 10), percent: parseInt(percent[1]!, 10), db: db ? parseFloat(db[1]!) : null });
    }
    const sw = /\[(on|off)\]/.exec(rest);
    if (hasSwitch && sw) switchChannels.push({ name, on: sw[1] === 'on' });
  }

  return {
    name: b.name,
    index: b.index,
    volume: hasVolume && volumeChannels.length > 0 ? { min: b.min, max: b.max, channels: volumeChannels } : null,
    switch: hasSwitch && switchChannels.length > 0 ? { channels: switchChannels } : null,
    enumeration: hasEnum && b.items.length > 0 ? { items: b.items, current: b.current ?? b.items[0]! } : null,
  };
}

/** Playback controls from `amixer scontents`. Capture-only controls are dropped. */
export function parseScontents(text: string): MixerControl[] {
  const blocks: Block[] = [];
  let block: Block | null = null;
  for (const line of text.split('\n')) {
    const header = HEADER.exec(line);
    if (header) {
      block = { name: header[1]!, index: parseInt(header[2]!, 10), caps: new Set(), min: 0, max: 0, items: [], current: null, lines: [] };
      blocks.push(block);
      continue;
    }
    if (!block) continue;
    const trimmed = line.trim();
    if (trimmed.startsWith('Capabilities:')) {
      for (const cap of trimmed.slice('Capabilities:'.length).trim().split(/\s+/)) block.caps.add(cap);
    } else if (trimmed.startsWith('Limits:')) {
      const limits = /Limits:\s+(?:Playback\s+)?(-?\d+)\s+-\s+(-?\d+)/.exec(trimmed);
      if (limits && !/Limits:\s+Capture/.test(trimmed)) {
        block.min = parseInt(limits[1]!, 10);
        block.max = parseInt(limits[2]!, 10);
      }
    } else if (trimmed.startsWith('Items:')) {
      block.items = [...trimmed.matchAll(/'([^']*)'/g)].map(m => m[1]!);
    } else if (/^Item0:/.test(trimmed)) {
      block.current = /'([^']*)'/.exec(trimmed)?.[1] ?? null;
    } else if (/(Playback|Capture) channels:/.test(trimmed)) {
      // channel names are read from the value lines
    } else {
      block.lines.push(line);
    }
  }
  return blocks.map(toControl).filter((c): c is MixerControl => c !== null);
}

function percentArg(p: number): string {
  if (!Number.isInteger(p) || p < 0 || p > 100) throw new MixerError('Percent must be an integer from 0 to 100', 400);
  return `${p}%`;
}

async function storeMixerState(): Promise<void> {
  try {
    if (needsSudo()) await run('sudo', ['alsactl', 'store']);
    else await run('alsactl', ['store']);
  } catch (err) {
    log.warn({ err }, 'alsactl store failed; mixer changes will not survive a reboot');
  }
}

export interface AlsaMixerOptions {
  readCards?: () => Promise<string>;
  portForCard?: (card: number) => Promise<string | null>;
  store?: () => Promise<void>;
  storeDelayMs?: number;
}

export class AlsaMixerService {
  private readonly readCards: () => Promise<string>;
  private readonly portForCard: (card: number) => Promise<string | null>;
  private readonly store: () => Promise<void>;
  private readonly storeDelayMs: number;
  private storeTimer: NodeJS.Timeout | null = null;

  constructor(opts: AlsaMixerOptions = {}) {
    this.readCards = opts.readCards ?? (() => fs.readFile('/proc/asound/cards', 'utf8').catch(() => ''));
    this.portForCard = opts.portForCard ?? (card => portLabelForCard(card));
    this.store = opts.store ?? storeMixerState;
    this.storeDelayMs = opts.storeDelayMs ?? 1000;
  }

  async listCards(): Promise<MixerCard[]> {
    const cards = parseCards(await this.readCards());
    const result: MixerCard[] = [];
    for (const [number, card] of [...cards].sort((a, b) => a[0] - b[0])) {
      result.push({ number, id: card.id, name: card.name, port: await this.portForCard(number) });
    }
    return result;
  }

  private async assertCard(cardId: string): Promise<void> {
    if (!CARD_ID.test(cardId)) throw new MixerError('Invalid card ID', 400);
    const cards = parseCards(await this.readCards());
    if (![...cards.values()].some(c => c.id === cardId)) throw new MixerError(`Card ${cardId} not found`, 404);
  }

  async getControls(cardId: string): Promise<MixerControl[]> {
    await this.assertCard(cardId);
    const { stdout } = await run('amixer', ['-D', `hw:CARD=${cardId}`, 'scontents']);
    return parseScontents(stdout);
  }

  async setControl(cardId: string, change: MixerChange): Promise<MixerControl> {
    const controls = await this.getControls(cardId);
    const control = controls.find(c => c.name === change.name && c.index === change.index);
    if (!control) throw new MixerError(`Control '${change.name}',${change.index} not found`, 404);

    const target = `${control.name},${control.index}`;
    let values: string[];
    if ('percent' in change) {
      if (!control.volume) throw new MixerError(`${control.name} has no volume`, 400);
      values = ['playback', percentArg(change.percent)];
    } else if ('percents' in change) {
      if (!control.volume) throw new MixerError(`${control.name} has no volume`, 400);
      const n = control.volume.channels.length;
      if (change.percents.length !== n) throw new MixerError(`${control.name} has ${n} channels`, 400);
      values = ['playback', change.percents.map(percentArg).join(',')];
    } else if ('on' in change) {
      if (!control.switch) throw new MixerError(`${control.name} has no switch`, 400);
      values = ['playback', change.on ? 'unmute' : 'mute'];
    } else {
      if (!control.enumeration) throw new MixerError(`${control.name} has no options`, 400);
      if (!control.enumeration.items.includes(change.item)) throw new MixerError(`'${change.item}' is not an option of ${control.name}`, 400);
      values = [change.item];
    }

    await run('amixer', ['-D', `hw:CARD=${cardId}`, '-q', 'sset', target, ...values]);
    this.scheduleStore();

    const updated = (await this.getControls(cardId)).find(c => c.name === control.name && c.index === control.index);
    if (!updated) throw new MixerError(`Control '${control.name}',${control.index} not found`, 404);
    return updated;
  }

  // One `alsactl store` after the last of a burst of changes (a dragged slider).
  private scheduleStore(): void {
    if (this.storeTimer) clearTimeout(this.storeTimer);
    this.storeTimer = setTimeout(() => {
      this.storeTimer = null;
      void this.store();
    }, this.storeDelayMs);
    this.storeTimer.unref?.();
  }
}

export const alsaMixerService = new AlsaMixerService();
