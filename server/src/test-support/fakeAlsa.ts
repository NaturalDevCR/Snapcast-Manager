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
      mkdirSync(path.join(pcmDir, 'sub0'), { recursive: true });
      writeFileSync(path.join(pcmDir, 'sub0', 'status'), 'closed\n');
      writeFileSync(path.join(pcmDir, 'sub0', 'hw_params'), 'closed\n');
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

  /** Opens a playback PCM as `pid` would (or closes it with pid = null). */
  setPcmOpen(
    card: number,
    device: number,
    pid: number | null,
    hw: { format: string; rate: number; channels: number } = { format: 'S16_LE', rate: 48000, channels: 2 },
  ): this {
    const sub = path.join(this.root, 'proc/asound', `card${card}`, `pcm${device}p`, 'sub0');
    mkdirSync(sub, { recursive: true });
    if (pid === null) {
      writeFileSync(path.join(sub, 'status'), 'closed\n');
      writeFileSync(path.join(sub, 'hw_params'), 'closed\n');
    } else {
      writeFileSync(path.join(sub, 'status'), `state: RUNNING\nowner_pid   : ${pid}\ntrigger_time: 1.000000000\n`);
      writeFileSync(
        path.join(sub, 'hw_params'),
        `access: RW_INTERLEAVED\nformat: ${hw.format}\nsubformat: STD\nchannels: ${hw.channels}\nrate: ${hw.rate} (${hw.rate}/1)\nperiod_size: 1024\nbuffer_size: 4096\n`,
      );
    }
    return this;
  }

  /** Adds /proc/<pid>/{comm,cgroup}; `unit` puts it in that systemd service. */
  addProcess(pid: number, comm: string, unit: string | null = null): this {
    const dir = path.join(this.root, 'proc', String(pid));
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'comm'), `${comm}\n`);
    const cgroup = unit ? `/system.slice/${unit}` : '/user.slice/user-1000.slice/session-1.scope';
    writeFileSync(path.join(dir, 'cgroup'), `0::${cgroup}\n`);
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
