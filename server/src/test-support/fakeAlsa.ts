// Temp fake of the parts of /dev/snd and /proc/asound that the physical
// output code reads. Tests point SNAPCLIENT_LAUNCH_ROOT (launcher) or the
// service's alsaRoot (Node) at `root`.
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from 'fs';
import * as os from 'os';
import * as path from 'path';

export interface FakeCard {
  number: number;
  id: string;
  name: string;
  driver?: string;
  playback?: { device: number; name: string }[];
  capture?: number[];
}

export class FakeAlsa {
  readonly root: string;
  private cards: FakeCard[] = [];

  constructor() {
    this.root = mkdtempSync(path.join(os.tmpdir(), 'fake-alsa-'));
    mkdirSync(path.join(this.root, 'dev/snd/by-path'), { recursive: true });
    mkdirSync(path.join(this.root, 'proc/asound'), { recursive: true });
    this.writeCards();
  }

  addCard(card: FakeCard): this {
    this.cards.push(card);
    const dir = path.join(this.root, 'proc/asound', `card${card.number}`);
    mkdirSync(dir, { recursive: true });
    for (const p of card.playback ?? []) {
      const pcmDir = path.join(dir, `pcm${p.device}p`);
      mkdirSync(pcmDir, { recursive: true });
      writeFileSync(
        path.join(pcmDir, 'info'),
        `card: ${card.number}\ndevice: ${p.device}\nsubdevice: 0\nstream: PLAYBACK\nid: ${p.name}\nname: ${p.name}\nsubname: subdevice #0\n`,
      );
    }
    for (const d of card.capture ?? []) {
      const pcmDir = path.join(dir, `pcm${d}c`);
      mkdirSync(pcmDir, { recursive: true });
      writeFileSync(
        path.join(pcmDir, 'info'),
        `card: ${card.number}\ndevice: ${d}\nsubdevice: 0\nstream: CAPTURE\nid: Capture\nname: Capture\n`,
      );
    }
    writeFileSync(path.join(this.root, 'dev/snd', `controlC${card.number}`), '');
    this.writeCards();
    return this;
  }

  removeCard(n: number): this {
    this.cards = this.cards.filter(c => c.number !== n);
    rmSync(path.join(this.root, 'proc/asound', `card${n}`), { recursive: true, force: true });
    rmSync(path.join(this.root, 'dev/snd', `controlC${n}`), { force: true });
    this.writeCards();
    return this;
  }

  link(name: string, card: number): this {
    const p = path.join(this.root, 'dev/snd/by-path', name);
    rmSync(p, { force: true });
    symlinkSync(`../controlC${card}`, p);
    return this;
  }

  unlink(name: string): this {
    rmSync(path.join(this.root, 'dev/snd/by-path', name), { force: true });
    return this;
  }

  cleanup(): void {
    rmSync(this.root, { recursive: true, force: true });
  }

  private writeCards(): void {
    const sorted = [...this.cards].sort((a, b) => a.number - b.number);
    const text = sorted
      .map(c => `${String(c.number).padStart(2)} [${c.id.padEnd(15)}]: ${c.driver ?? 'USB-Audio'} - ${c.name}\n                      ${c.name} at fake\n`)
      .join('');
    writeFileSync(path.join(this.root, 'proc/asound/cards'), text || '--- no soundcards ---\n');
  }
}
