# Physical Output Paths Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let each snapclient instance be bound to a physical ALSA port (`/dev/snd/by-path/<link>` + PCM number) that is resolved to `hw:N,D` on every unit start, so zones keep their DAC across reboots.

**Architecture:** A POSIX `sh` launcher (`server/scripts/snapclient-launch.sh`) becomes the `ExecStart` of physical-port units. It resolves the port, writes a state file, runs snapclient as a child and stops it if the port moves. Node lists ports from `/dev/snd/by-path` + `/proc/asound`, stores `output_path`/`output_dev`, plays a test tone through the same launcher (`--resolve`), and shows the last start. Legacy instances keep their exact current unit and env file.

**Tech Stack:** Node/Express/TypeScript server (tests: `node:test` + ts-node), better-sqlite3, Zod, Vue 3 + Pinia + vue-i18n client (tests: vitest), POSIX `sh` (dash on Debian).

**Spec:** `docs/superpowers/specs/2026-12-02-physical-output-paths-design.md`

## Global Constraints

- Work in the worktree `.claude/worktrees/physical-output-paths`, branch `feat/physical-output-paths` (from `main` at v0.4.5). Run `npm ci` in `server/` and `client/` and at the repo root once before Task 1.
- Legacy instances (`output_path IS NULL`): env file and unit must stay byte-for-byte identical to today's `buildEnvContent()` / `buildServiceContent()` output.
- Never start snapclient on `default` or another card when the saved port is missing or invalid.
- `host_id` and `instance_num` never change when an instance switches outputs.
- Launcher is POSIX `sh` only (no bash-isms): `[ ]`, `case`, `$(( ))`, no arrays, no `[[ ]]`, no `local`.
- Launcher exit codes: `2` invalid input, `3` link is not a `controlC<N>`, `4` PCM missing or not playback, `5` port missing after the wait, `6` port moved while running, `143` stopped by SIGTERM/SIGINT.
- Launcher state statuses: `running`, `exited`, `missing`, `invalid`, `not-playback`, `lost`.
- Tone: 700 Hz, 1 s, stereo S16_LE 48 kHz, −24 dBFS peak, 20 ms linear fades, played with `aplay -q -t raw -D <pcm> -f S16_LE -r 48000 -c 2 -`, 10 s timeout, no sudo.
- New UI strings go in both `client/src/locales/en/clientDashboard.json` and `client/src/locales/es/clientDashboard.json`.
- Commit messages: conventional commits ending with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Server tests: `cd server && npm test` (runs `node --test` over `src/**/*.test.ts`). Single file: `cd server && LOG_LEVEL=silent node --test --require ts-node/register src/<path>.test.ts`.
- Client tests: `cd client && npx vitest run <path>`; typecheck `cd client && npx vue-tsc -b`.
- Lint: `npx eslint server/src client/src shared` from the repo root must report 0 errors.

## File Structure

| File | Responsibility |
|------|----------------|
| `server/scripts/snapclient-launch.sh` (new) | Resolve port → `hw:N,D`, wait for late DACs, write state, supervise snapclient. `--resolve` mode for the tone. |
| `server/src/test-support/fakeAlsa.ts` (new) | Temp fake `/dev/snd` + `/proc/asound` tree for tests. Excluded from the build. |
| `server/src/services/snapclientLaunch.test.ts` (new) | Spawns the launcher against `FakeAlsa`. |
| `server/src/services/snapclientOutputs.ts` (new) | Pure/fs helpers: list physical outputs, path validation, twins, port labels, card lookup, state file parsing, tone samples. |
| `server/src/services/snapclientOutputs.test.ts` (new) | Tests for the above. |
| `server/src/database/migrations.ts` | Migration 8: `output_path`, `output_dev`. |
| `server/src/services/snapclientInstances.ts` | Physical-port unit/env, output selection rules, instance view, tone. |
| `server/src/services/snapclientInstances.test.ts` | New tests appended. |
| `server/src/platform/exec.ts` | `RunOptions.input` accepts `Buffer`. |
| `shared/snapclientInstances.ts` | New shared types. |
| `server/src/schemas/snapclientInstances.ts` | Create schema accepts a physical output; tone body schema. |
| `server/src/routes/snapclientInstances.ts` | `GET /outputs`, `POST /outputs/tone`, `POST /:id/tone`, 400 for selection errors. |
| `server/src/routes/snapclientInstances.test.ts` (new) | Route tests. |
| `client/src/stores/snapclientInstances.ts` | `outputs`, `fetchOutputs`, `testInstanceTone`, `testOutputTone`. |
| `client/src/components/snapclient/OutputPicker.vue` (new) | Port list + test tone + "I heard it" confirmation. |
| `client/src/components/snapclient/InstanceOutputSummary.vue` (new) | Saved output + last start on the instance card. |
| `client/src/components/snapclient/__tests__/*.test.ts` (new) | Component tests. |
| `client/src/views/ClientDashboard.vue` | Wire the two components; mixer uses `mixerCard`. |
| `client/src/locales/{en,es}/clientDashboard.json` | Strings. |
| `server/src/services/snapclientDiagnostics.ts` (new, Task 9) | Read-only: PCM per zone now, who holds it, format/rate, conflicts. |
| `client/src/components/snapclient/OutputDiagnostics.vue` (new, Task 9) | Diagnostics list with warnings and per-zone tone. |
| `.github/workflows/release.yml` | Ship the launcher. |
| `docs/snapclient-outputs.md` (new), `docs/api.md` | User docs and API reference. |

---

### Task 1: Launcher script and fake ALSA tree

**Files:**
- Create: `server/scripts/snapclient-launch.sh`
- Create: `server/src/test-support/fakeAlsa.ts`
- Create: `server/src/services/snapclientLaunch.test.ts`
- Modify: `server/tsconfig.json` (exclude `src/test-support/**`)

**Interfaces:**
- Produces: launcher CLI. Env in: `SNAPCLIENT_OUTPUT_PATH`, `SNAPCLIENT_OUTPUT_DEV`, `SNAPCLIENT_OPTS`, `RUNTIME_DIRECTORY`; test-only `SNAPCLIENT_LAUNCH_ROOT`, `SNAPCLIENT_BIN`, `SNAPCLIENT_LAUNCH_WAIT`, `SNAPCLIENT_LAUNCH_POLL`. `--resolve` prints `hw:N,D`. State file `$RUNTIME_DIRECTORY/state` with lines `status=`, `path=`, `dev=`, `pcm=`, `at=`.
- Produces: `class FakeAlsa { root: string; addCard(card: FakeCard): this; removeCard(n: number): this; link(name: string, card: number): this; unlink(name: string): this; cleanup(): void }`, `interface FakeCard { number: number; id: string; name: string; driver?: string; playback?: { device: number; name: string }[]; capture?: number[] }`.

- [ ] **Step 1: Write the fake ALSA helper**

`server/src/test-support/fakeAlsa.ts`:

```ts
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
```

In `server/tsconfig.json`, change the `exclude` array to:

```json
  "exclude": [
    "node_modules",
    "src/**/*.test.ts",
    "src/test-support/**"
  ],
```

- [ ] **Step 2: Write the failing launcher tests**

`server/src/services/snapclientLaunch.test.ts`:

```ts
// Runs server/scripts/snapclient-launch.sh with `sh` (dash on the Ubuntu
// CI runner, like Debian hosts) against a FakeAlsa tree and a fake
// snapclient that records its argv and waits to be killed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'child_process';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, chmodSync, rmSync } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { FakeAlsa } from '../test-support/fakeAlsa';

const LAUNCHER = path.join(__dirname, '../../scripts/snapclient-launch.sh');
const USB = 'pci-0000:00:14.0-usb-0:1.2:1.0';
const USBV2 = 'pci-0000:00:14.0-usbv2-0:1.2:1.0';
const APPLE = { id: 'A', name: 'USB-C to 3.5mm Headphone Jack Adapter', playback: [{ device: 0, name: 'USB Audio' }] };

interface Sandbox { alsa: FakeAlsa; dir: string; argsFile: string; killedFile: string; fakeBin: string; stateDir: string }

function sandbox(): Sandbox {
  const alsa = new FakeAlsa();
  const dir = mkdtempSync(path.join(os.tmpdir(), 'launch-test-'));
  const argsFile = path.join(dir, 'args');
  const killedFile = path.join(dir, 'killed');
  const fakeBin = path.join(dir, 'snapclient');
  writeFileSync(
    fakeBin,
    `#!/bin/sh\ntrap 'echo killed > "${killedFile}"; exit 0' TERM\necho "$@" > "${argsFile}"\nwhile :; do sleep 0.1; done\n`,
  );
  chmodSync(fakeBin, 0o755);
  return { alsa, dir, argsFile, killedFile, fakeBin, stateDir: dir };
}

function cleanup(s: Sandbox) {
  s.alsa.cleanup();
  rmSync(s.dir, { recursive: true, force: true });
}

function env(s: Sandbox, extra: Record<string, string>): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    SNAPCLIENT_LAUNCH_ROOT: s.alsa.root,
    SNAPCLIENT_BIN: s.fakeBin,
    SNAPCLIENT_LAUNCH_WAIT: '0',
    SNAPCLIENT_LAUNCH_POLL: '0.2',
    SNAPCLIENT_OPTS: '-h 127.0.0.1 -p 1704 --hostID zone1 --instance 1',
    RUNTIME_DIRECTORY: s.stateDir,
    ...extra,
  };
}

function start(s: Sandbox, extra: Record<string, string>, args: string[] = []) {
  const child = spawn('sh', [LAUNCHER, ...args], { env: env(s, extra) });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', d => (stdout += d));
  child.stderr.on('data', d => (stderr += d));
  const done = new Promise<{ code: number | null; stdout: string; stderr: string }>(resolve =>
    child.on('close', code => resolve({ code, stdout, stderr })),
  );
  return { child, done };
}

async function waitFor(check: () => boolean, ms = 3000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise(r => setTimeout(r, 50));
  }
}

function state(s: Sandbox): Record<string, string> {
  const text = readFileSync(path.join(s.stateDir, 'state'), 'utf8');
  return Object.fromEntries(text.trim().split('\n').map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
}

test('--resolve follows the same port from controlC0 to controlC2', async () => {
  const s = sandbox();
  try {
    s.alsa.addCard({ number: 0, ...APPLE }).link(USB, 0);
    const first = await start(s, { SNAPCLIENT_OUTPUT_PATH: USB, SNAPCLIENT_OUTPUT_DEV: '0' }, ['--resolve']).done;
    assert.equal(first.code, 0, first.stderr);
    assert.equal(first.stdout.trim(), 'hw:0,0');

    s.alsa.removeCard(0).addCard({ number: 2, ...APPLE }).link(USB, 2);
    const second = await start(s, { SNAPCLIENT_OUTPUT_PATH: USB, SNAPCLIENT_OUTPUT_DEV: '0' }, ['--resolve']).done;
    assert.equal(second.code, 0, second.stderr);
    assert.equal(second.stdout.trim(), 'hw:2,0');
  } finally {
    cleanup(s);
  }
});

test('--resolve never writes the state file', async () => {
  const s = sandbox();
  try {
    s.alsa.addCard({ number: 1, ...APPLE }).link(USB, 1);
    await start(s, { SNAPCLIENT_OUTPUT_PATH: USB, SNAPCLIENT_OUTPUT_DEV: '0' }, ['--resolve']).done;
    assert.equal(existsSync(path.join(s.stateDir, 'state')), false);
  } finally {
    cleanup(s);
  }
});

test('missing DAC: exit 5, snapclient never runs, state says missing', async () => {
  const s = sandbox();
  try {
    s.alsa.addCard({ number: 0, ...APPLE }).link('pci-0000:00:14.0-usb-0:1.3:1.0', 0);
    const r = await start(s, { SNAPCLIENT_OUTPUT_PATH: USB, SNAPCLIENT_OUTPUT_DEV: '0' }).done;
    assert.equal(r.code, 5);
    assert.match(r.stderr, /not connected/);
    assert.equal(existsSync(s.argsFile), false, 'snapclient must not start on another card');
    assert.equal(state(s).status, 'missing');
    assert.equal(state(s).path, USB);
  } finally {
    cleanup(s);
  }
});

test('DAC that appears during the wait is picked up', async () => {
  const s = sandbox();
  try {
    const run = start(s, { SNAPCLIENT_OUTPUT_PATH: USB, SNAPCLIENT_OUTPUT_DEV: '0', SNAPCLIENT_LAUNCH_WAIT: '5' });
    await new Promise(r => setTimeout(r, 300));
    s.alsa.addCard({ number: 3, ...APPLE }).link(USB, 3);
    await waitFor(() => existsSync(s.argsFile));
    assert.match(readFileSync(s.argsFile, 'utf8'), /-s hw:3,0/);
    assert.equal(state(s).status, 'running');
    assert.equal(state(s).pcm, 'hw:3,0');
    run.child.kill('SIGTERM');
    const r = await run.done;
    assert.equal(r.code, 143);
  } finally {
    cleanup(s);
  }
});

test('passes SNAPCLIENT_OPTS through and adds -s with the resolved PCM', async () => {
  const s = sandbox();
  try {
    s.alsa.addCard({ number: 4, ...APPLE }).link(USB, 4);
    const run = start(s, { SNAPCLIENT_OUTPUT_PATH: USB, SNAPCLIENT_OUTPUT_DEV: '0' });
    await waitFor(() => existsSync(s.argsFile));
    assert.equal(readFileSync(s.argsFile, 'utf8').trim(), '-h 127.0.0.1 -p 1704 --hostID zone1 --instance 1 -s hw:4,0');
    run.child.kill('SIGTERM');
    await run.done;
  } finally {
    cleanup(s);
  }
});

test('capture-only PCM: exit 4, state not-playback', async () => {
  const s = sandbox();
  try {
    s.alsa.addCard({ number: 1, id: 'Mic', name: 'USB Mic', capture: [0] }).link(USB, 1);
    const r = await start(s, { SNAPCLIENT_OUTPUT_PATH: USB, SNAPCLIENT_OUTPUT_DEV: '0' }).done;
    assert.equal(r.code, 4);
    assert.equal(state(s).status, 'not-playback');
    assert.equal(existsSync(s.argsFile), false);
  } finally {
    cleanup(s);
  }
});

test('only the usbv2 twin exists: still resolves', async () => {
  const s = sandbox();
  try {
    s.alsa.addCard({ number: 2, ...APPLE }).link(USBV2, 2);
    const r = await start(s, { SNAPCLIENT_OUTPUT_PATH: USB, SNAPCLIENT_OUTPUT_DEV: '0' }, ['--resolve']).done;
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout.trim(), 'hw:2,0');
  } finally {
    cleanup(s);
  }
});

test('invalid inputs: exit 2', async () => {
  const s = sandbox();
  try {
    for (const [p, d] of [['../x', '0'], ['a/b', '0'], [USB, 'x'], ['', '0'], [USB, '']]) {
      const r = await start(s, { SNAPCLIENT_OUTPUT_PATH: p, SNAPCLIENT_OUTPUT_DEV: d }, ['--resolve']).done;
      assert.equal(r.code, 2, `path=${p} dev=${d}`);
    }
  } finally {
    cleanup(s);
  }
});

test('link that is not a controlC device: exit 3', async () => {
  const s = sandbox();
  try {
    const { symlinkSync } = await import('fs');
    symlinkSync('../pcmC0D0p', path.join(s.alsa.root, 'dev/snd/by-path', USB));
    const r = await start(s, { SNAPCLIENT_OUTPUT_PATH: USB, SNAPCLIENT_OUTPUT_DEV: '0' }, ['--resolve']).done;
    assert.equal(r.code, 3);
  } finally {
    cleanup(s);
  }
});

test('port moves while running: snapclient stopped, exit 6, state lost', async () => {
  const s = sandbox();
  try {
    s.alsa.addCard({ number: 2, ...APPLE }).addCard({ number: 3, ...APPLE, id: 'A_1' }).link(USB, 2);
    const run = start(s, { SNAPCLIENT_OUTPUT_PATH: USB, SNAPCLIENT_OUTPUT_DEV: '0' });
    await waitFor(() => existsSync(s.argsFile));
    s.alsa.link(USB, 3);
    const r = await run.done;
    assert.equal(r.code, 6);
    assert.equal(state(s).status, 'lost');
    assert.equal(existsSync(s.killedFile), true, 'snapclient must be killed');
  } finally {
    cleanup(s);
  }
});

test('port unplugged while running: snapclient stopped, exit 6', async () => {
  const s = sandbox();
  try {
    s.alsa.addCard({ number: 2, ...APPLE }).link(USB, 2);
    const run = start(s, { SNAPCLIENT_OUTPUT_PATH: USB, SNAPCLIENT_OUTPUT_DEV: '0' });
    await waitFor(() => existsSync(s.argsFile));
    s.alsa.unlink(USB).removeCard(2);
    const r = await run.done;
    assert.equal(r.code, 6);
    assert.equal(existsSync(s.killedFile), true);
  } finally {
    cleanup(s);
  }
});
```

- [ ] **Step 3: Run the tests to verify they fail**

Run: `cd server && LOG_LEVEL=silent node --test --require ts-node/register src/services/snapclientLaunch.test.ts`
Expected: every test FAILS (launcher file does not exist; `sh` exits 127).

- [ ] **Step 4: Write the launcher**

`server/scripts/snapclient-launch.sh`:

```sh
#!/bin/sh
# snapclient-launch.sh -- start snapclient on a physical ALSA port.
#
# ExecStart of snapclient instances that Snapcast Manager binds to a port
# under /dev/snd/by-path. ALSA card numbers and IDs (A, A_1, ...) depend on
# detection order, so the port is resolved to hw:<card>,<dev> on every
# start. A missing or wrong port never falls back to another card.
#
# Environment (from the instance's EnvironmentFile):
#   SNAPCLIENT_OUTPUT_PATH  link name under /dev/snd/by-path
#   SNAPCLIENT_OUTPUT_DEV   PCM device number
#   SNAPCLIENT_OPTS         snapclient options without -s
#   RUNTIME_DIRECTORY       set by systemd (RuntimeDirectory=); state file
# Test-only: SNAPCLIENT_LAUNCH_ROOT, SNAPCLIENT_BIN, SNAPCLIENT_LAUNCH_WAIT,
#   SNAPCLIENT_LAUNCH_POLL.
#
# --resolve: print hw:<card>,<dev> and exit; no wait, no state file. Used
#   by Snapcast Manager's test tone so it plays where snapclient would.
#
# Exit codes: 2 invalid input, 3 link is not a controlC device, 4 PCM
# missing or not playback, 5 port missing after the wait, 6 port moved
# while running, 143 stopped by a signal. Otherwise snapclient's own code.
set -u

ROOT="${SNAPCLIENT_LAUNCH_ROOT:-}"
BYPATH_DIR="$ROOT/dev/snd/by-path"
ASOUND_DIR="$ROOT/proc/asound"
SNAPCLIENT_BIN="${SNAPCLIENT_BIN:-/usr/bin/snapclient}"
WAIT="${SNAPCLIENT_LAUNCH_WAIT:-30}"
POLL="${SNAPCLIENT_LAUNCH_POLL:-2}"
OUTPUT_PATH="${SNAPCLIENT_OUTPUT_PATH:-}"
OUTPUT_DEV="${SNAPCLIENT_OUTPUT_DEV:-}"
OPTS="${SNAPCLIENT_OPTS:-}"
STATE_FILE=""
if [ -n "${RUNTIME_DIRECTORY:-}" ]; then
  STATE_FILE="${RUNTIME_DIRECTORY%%:*}/state"
fi
MODE="launch"
if [ "${1:-}" = "--resolve" ]; then
  MODE="resolve"
  STATE_FILE=""
fi

write_state() {
  [ -n "$STATE_FILE" ] || return 0
  tmp="$STATE_FILE.tmp"
  {
    printf 'status=%s\n' "$1"
    printf 'path=%s\n' "$OUTPUT_PATH"
    printf 'dev=%s\n' "$OUTPUT_DEV"
    printf 'pcm=%s\n' "${2:-}"
    printf 'at=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  } > "$tmp" && mv "$tmp" "$STATE_FILE"
}

fail() {
  echo "snapclient-launch: $3" >&2
  write_state "$2" ""
  exit "$1"
}

case "$OUTPUT_PATH" in
  ''|*/*|.*|*..*) fail 2 invalid "invalid output path '$OUTPUT_PATH'" ;;
esac
case "$OUTPUT_DEV" in
  ''|*[!0-9]*) fail 2 invalid "invalid PCM device number '$OUTPUT_DEV'" ;;
esac

# udev creates two names for the same USB port (-usb- and -usbv2-).
twin() {
  case "$1" in
    *-usbv2-*) printf '%s\n' "$1" | sed 's/-usbv2-/-usb-/' ;;
    *-usb-*) printf '%s\n' "$1" | sed 's/-usb-/-usbv2-/' ;;
  esac
}

find_link() {
  for name in "$OUTPUT_PATH" "$(twin "$OUTPUT_PATH")"; do
    [ -n "$name" ] || continue
    if [ -L "$BYPATH_DIR/$name" ]; then
      printf '%s\n' "$BYPATH_DIR/$name"
      return 0
    fi
  done
  return 1
}

card_of() {
  target=$(readlink "$1") || return 1
  base=${target##*/}
  case "$base" in
    controlC*) n=${base#controlC} ;;
    *) return 1 ;;
  esac
  case "$n" in
    ''|*[!0-9]*) return 1 ;;
  esac
  printf '%s\n' "$n"
}

resolve() {
  waited=0
  while ! link=$(find_link); do
    if [ "$waited" -ge "$1" ]; then
      fail 5 missing "output port $OUTPUT_PATH is not connected"
    fi
    sleep 1
    waited=$((waited + 1))
  done
  CARD=$(card_of "$link") || fail 3 invalid "$link does not point at an ALSA control device"
  info="$ASOUND_DIR/card$CARD/pcm${OUTPUT_DEV}p/info"
  if [ ! -f "$info" ] || ! grep -q '^stream: PLAYBACK' "$info"; then
    fail 4 not-playback "card $CARD has no playback PCM $OUTPUT_DEV"
  fi
  PCM="hw:$CARD,$OUTPUT_DEV"
}

if [ "$MODE" = "resolve" ]; then
  resolve 0
  printf '%s\n' "$PCM"
  exit 0
fi

resolve "$WAIT"
write_state running "$PCM"
echo "snapclient-launch: $OUTPUT_PATH -> $PCM" >&2

# OPTS is split on spaces on purpose, like systemd's $SNAPCLIENT_OPTS.
# shellcheck disable=SC2086
"$SNAPCLIENT_BIN" $OPTS -s "$PCM" &
child=$!
sleeper=""

stop() {
  [ -n "$sleeper" ] && kill "$sleeper" 2>/dev/null
  kill -TERM "$child" 2>/dev/null
  wait "$child" 2>/dev/null
  exit 143
}
trap stop TERM INT

# Watch the port. If a DAC is unplugged, another one can take its card
# number, and snapclient would reopen hw:N,D on the wrong DAC.
while kill -0 "$child" 2>/dev/null; do
  sleep "$POLL" &
  sleeper=$!
  wait "$sleeper"
  sleeper=""
  kill -0 "$child" 2>/dev/null || break
  now=""
  if link=$(find_link); then
    now=$(card_of "$link") || now=""
  fi
  if [ "$now" != "$CARD" ]; then
    echo "snapclient-launch: $OUTPUT_PATH no longer points at card $CARD; stopping snapclient" >&2
    kill -TERM "$child" 2>/dev/null
    wait "$child" 2>/dev/null
    write_state lost "$PCM"
    exit 6
  fi
done

wait "$child"
rc=$?
write_state exited "$PCM"
exit "$rc"
```

Make it executable in git:

```bash
chmod +x server/scripts/snapclient-launch.sh
git add server/scripts/snapclient-launch.sh
git update-index --chmod=+x server/scripts/snapclient-launch.sh
```

- [ ] **Step 5: Run the tests to verify they pass**

Run: `cd server && LOG_LEVEL=silent node --test --require ts-node/register src/services/snapclientLaunch.test.ts`
Expected: 11 tests PASS. If `dash` is installed locally, also run once with it to catch bash-isms: `sh -n server/scripts/snapclient-launch.sh && dash -n server/scripts/snapclient-launch.sh` (no output = OK). CI's Ubuntu `sh` is dash, so CI runs the real check.

- [ ] **Step 6: Commit**

```bash
git add server/scripts/snapclient-launch.sh server/src/test-support/fakeAlsa.ts server/src/services/snapclientLaunch.test.ts server/tsconfig.json
git commit -m "feat(snapclient): add launcher that resolves a physical ALSA port on every start" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 2: Output listing, labels, state parsing and tone samples

**Files:**
- Create: `server/src/services/snapclientOutputs.ts`
- Create: `server/src/services/snapclientOutputs.test.ts`
- Modify: `server/src/services/snapclientInstances.ts:310-314` (use the shared `isAudioOutputDevice`)

**Interfaces:**
- Consumes: `FakeAlsa` (Task 1).
- Produces (all exported from `server/src/services/snapclientOutputs.ts`):
  - `LAUNCHER_PATH: string`, `LAUNCH_STATE_DIR: string` (`'/run/snapclient-manager'`)
  - `interface PhysicalOutput { path: string; port: string; cardNumber: number; cardId: string; cardName: string; device: number; deviceName: string; pcm: string }`
  - `type LaunchStatus = 'running' | 'exited' | 'missing' | 'invalid' | 'not-playback' | 'lost'`
  - `interface LastStart { status: LaunchStatus; path: string; port: string; dev: number | null; pcm: string | null; at: string | null }`
  - `isAudioOutputDevice(cardName: string, deviceName: string): boolean`
  - `isValidOutputPath(p: string): boolean`
  - `canonicalOutputPath(p: string): string` (`-usbv2-` → `-usb-`)
  - `portLabel(p: string): string`
  - `parseCards(text: string): Map<number, { id: string; name: string }>`
  - `cardNumberForPath(p: string, root?: string): Promise<number | null>`
  - `cardNumberForId(cardId: string, root?: string): Promise<number | null>`
  - `listPhysicalOutputs(root?: string): Promise<PhysicalOutput[]>`
  - `parseLaunchState(text: string): LastStart | null`
  - `readLaunchState(id: string, dir?: string): Promise<LastStart | null>`
  - `TONE` constants and `buildToneSamples(): Buffer`

- [ ] **Step 1: Write the failing tests**

`server/src/services/snapclientOutputs.test.ts`:

```ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { FakeAlsa } from '../test-support/fakeAlsa';
import {
  buildToneSamples,
  canonicalOutputPath,
  cardNumberForId,
  cardNumberForPath,
  isValidOutputPath,
  listPhysicalOutputs,
  parseLaunchState,
  portLabel,
  readLaunchState,
  TONE,
} from './snapclientOutputs';

const usb = (port: string) => `pci-0000:00:14.0-usb-0:${port}:1.0`;
const usbv2 = (port: string) => `pci-0000:00:14.0-usbv2-0:${port}:1.0`;
const APPLE = 'USB-C to 3.5mm Headphone Jack Adapter';

function wyse(): FakeAlsa {
  // Built-in jack (card 0, with HDMI PCMs) and two identical Apple DACs.
  return new FakeAlsa()
    .addCard({ number: 0, id: 'PCH', name: 'HDA Intel PCH', driver: 'HDA-Intel', playback: [{ device: 0, name: 'ALC236 Analog' }, { device: 3, name: 'HDMI 0' }], capture: [0] })
    .addCard({ number: 1, id: 'A', name: APPLE, playback: [{ device: 0, name: 'USB Audio' }] })
    .addCard({ number: 2, id: 'A_1', name: APPLE, playback: [{ device: 0, name: 'USB Audio' }] })
    .link('pci-0000:00:1f.3', 0)
    .link(usb('1.2'), 1)
    .link(usbv2('1.2'), 1)
    .link(usb('1.3'), 2)
    .link(usbv2('1.3'), 2);
}

test('listPhysicalOutputs() shows each port once, playback only, without HDMI', async () => {
  const alsa = wyse();
  try {
    const outputs = await listPhysicalOutputs(alsa.root);
    assert.deepEqual(
      outputs.map(o => [o.path, o.device, o.pcm]),
      [
        ['pci-0000:00:14.0-usb-0:1.2:1.0', 0, 'hw:1,0'],
        ['pci-0000:00:14.0-usb-0:1.3:1.0', 0, 'hw:2,0'],
        ['pci-0000:00:1f.3', 0, 'hw:0,0'],
      ],
    );
    const dac = outputs[0];
    assert.equal(dac.cardName, APPLE);
    assert.equal(dac.cardId, 'A');
    assert.equal(dac.deviceName, 'USB Audio');
    assert.equal(dac.port, 'USB 1.2');
    assert.equal(outputs[2].port, 'PCI 00:1f.3');
  } finally {
    alsa.cleanup();
  }
});

test('listPhysicalOutputs() keeps a usbv2-only port', async () => {
  const alsa = new FakeAlsa().addCard({ number: 5, id: 'A', name: APPLE, playback: [{ device: 0, name: 'USB Audio' }] }).link(usbv2('2.1'), 5);
  try {
    const outputs = await listPhysicalOutputs(alsa.root);
    assert.deepEqual(outputs.map(o => o.path), [usbv2('2.1')]);
  } finally {
    alsa.cleanup();
  }
});

test('listPhysicalOutputs() returns [] when /dev/snd/by-path is missing', async () => {
  const outputs = await listPhysicalOutputs(path.join(os.tmpdir(), 'does-not-exist-' + Date.now()));
  assert.deepEqual(outputs, []);
});

test('cardNumberForPath() follows the link and its twin', async () => {
  const alsa = new FakeAlsa().addCard({ number: 4, id: 'A', name: APPLE, playback: [{ device: 0, name: 'USB Audio' }] }).link(usbv2('1.4'), 4);
  try {
    assert.equal(await cardNumberForPath(usb('1.4'), alsa.root), 4);
    assert.equal(await cardNumberForPath(usb('9.9'), alsa.root), null);
  } finally {
    alsa.cleanup();
  }
});

test('cardNumberForId() maps an ALSA card ID to its current number', async () => {
  const alsa = wyse();
  try {
    assert.equal(await cardNumberForId('A_1', alsa.root), 2);
    assert.equal(await cardNumberForId('Nope', alsa.root), null);
  } finally {
    alsa.cleanup();
  }
});

test('isValidOutputPath() accepts by-path names and rejects traversal', () => {
  assert.equal(isValidOutputPath(usb('1.2')), true);
  assert.equal(isValidOutputPath('pci-0000:00:1f.3'), true);
  assert.equal(isValidOutputPath('platform-bcm2835_audio'), true);
  for (const bad of ['', '../controlC0', 'a/b', '.hidden', 'x..y', 'a b', 'a;b']) {
    assert.equal(isValidOutputPath(bad), false, bad);
  }
});

test('canonicalOutputPath() prefers the -usb- name', () => {
  assert.equal(canonicalOutputPath(usbv2('1.2')), usb('1.2'));
  assert.equal(canonicalOutputPath(usb('1.2')), usb('1.2'));
  assert.equal(canonicalOutputPath('pci-0000:00:1f.3'), 'pci-0000:00:1f.3');
});

test('portLabel() gives a short label', () => {
  assert.equal(portLabel(usb('1.2')), 'USB 1.2');
  assert.equal(portLabel(usbv2('1.4.3')), 'USB 1.4.3');
  assert.equal(portLabel('pci-0000:00:1f.3'), 'PCI 00:1f.3');
  assert.equal(portLabel('platform-bcm2835_audio'), 'platform-bcm2835_audio');
});

test('parseLaunchState() reads the launcher state file', () => {
  const s = parseLaunchState(`status=running\npath=${usb('1.2')}\ndev=0\npcm=hw:2,0\nat=2026-12-02T14:32:00Z\n`);
  assert.deepEqual(s, { status: 'running', path: usb('1.2'), port: 'USB 1.2', dev: 0, pcm: 'hw:2,0', at: '2026-12-02T14:32:00Z' });
  const missing = parseLaunchState(`status=missing\npath=${usb('1.3')}\ndev=0\npcm=\nat=2026-12-02T14:33:00Z\n`);
  assert.equal(missing?.status, 'missing');
  assert.equal(missing?.pcm, null);
  assert.equal(parseLaunchState('garbage'), null);
  assert.equal(parseLaunchState('status=weird\npath=x\n'), null);
});

test('readLaunchState() reads <dir>/<id>/state and returns null when absent', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'state-'));
  try {
    mkdirSync(path.join(dir, 'abc'));
    writeFileSync(path.join(dir, 'abc', 'state'), `status=lost\npath=${usb('1.2')}\ndev=0\npcm=hw:1,0\nat=2026-12-02T15:00:00Z\n`);
    assert.equal((await readLaunchState('abc', dir))?.status, 'lost');
    assert.equal(await readLaunchState('missing', dir), null);
    assert.equal(await readLaunchState('../abc', dir), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('buildToneSamples(): 1 s stereo S16LE, -24 dBFS peak, 700 Hz, faded ends', () => {
  const buf = buildToneSamples();
  const frames = TONE.sampleRate * TONE.seconds;
  assert.equal(buf.length, frames * TONE.channels * 2);

  const left: number[] = [];
  for (let i = 0; i < frames; i++) {
    const l = buf.readInt16LE(i * 4);
    const r = buf.readInt16LE(i * 4 + 2);
    assert.equal(l, r);
    left.push(l);
  }
  const peak = Math.max(...left.map(Math.abs));
  const expectedPeak = 32767 * 10 ** (-24 / 20);
  assert.ok(Math.abs(peak - expectedPeak) < 5, `peak ${peak}`);

  assert.equal(left[0], 0);
  assert.equal(left[frames - 1], 0);
  const fadeFrames = TONE.sampleRate * TONE.fadeSeconds;
  assert.ok(Math.max(...left.slice(0, fadeFrames / 4).map(Math.abs)) < expectedPeak / 2, 'fade in');

  let crossings = 0;
  for (let i = 1; i < frames; i++) if ((left[i - 1] < 0) !== (left[i] < 0)) crossings++;
  assert.ok(Math.abs(crossings - 2 * TONE.frequency) <= 4, `crossings ${crossings}`);
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `cd server && LOG_LEVEL=silent node --test --require ts-node/register src/services/snapclientOutputs.test.ts`
Expected: FAIL with `Cannot find module './snapclientOutputs'`.

- [ ] **Step 3: Write the module**

`server/src/services/snapclientOutputs.ts`:

```ts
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
```

In `server/src/services/snapclientInstances.ts`, replace the private method at lines 310-314:

```ts
  /** Returns true if the device is an audio output (not HDMI/SPDIF/DisplayPort). */
  private isAudioOutputDevice(cardName: string, deviceName: string): boolean {
    const nonOutput = /hdmi|displayport|vc4[.\-_]?hdmi|mai\s*pcm|s\/pdif|spdif|iec958|digital\s+output/i;
    return !nonOutput.test(cardName) && !nonOutput.test(deviceName);
  }
```

with nothing, add `import { isAudioOutputDevice } from './snapclientOutputs';` to the imports, and change the filter in `listAudioDevices()` to:

```ts
    return merged.filter(d => isAudioOutputDevice(d.cardName, d.deviceName));
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `cd server && LOG_LEVEL=silent node --test --require ts-node/register src/services/snapclientOutputs.test.ts src/services/snapclientInstances.test.ts`
Expected: all PASS.

- [ ] **Step 5: Commit**

```bash
git add server/src/services/snapclientOutputs.ts server/src/services/snapclientOutputs.test.ts server/src/services/snapclientInstances.ts
git commit -m "feat(snapclient): list physical ALSA ports and read launcher state" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 3: Store physical outputs and generate their units

**Files:**
- Modify: `server/src/database/migrations.ts` (append migration 8)
- Modify: `shared/snapclientInstances.ts`
- Modify: `server/src/services/snapclientInstances.ts`
- Modify: `server/src/services/snapclientInstances.test.ts` (append tests)

**Interfaces:**
- Consumes: `listPhysicalOutputs`, `cardNumberForPath`, `cardNumberForId`, `canonicalOutputPath`, `isValidOutputPath`, `portLabel`, `readLaunchState`, `LAUNCHER_PATH`, `LAUNCH_STATE_DIR`, `LastStart`, `PhysicalOutput` (Task 2).
- Produces (server, `snapclientInstances.ts`):
  - `interface SnapclientInstance` gains `outputPath: string | null; outputDev: number | null`.
  - `interface SnapclientInstanceView extends SnapclientInstance { status: string; outputPort: string | null; lastStart: LastStart | null; mixerCard: string | null }`
  - `interface InstanceInput { name: string; host: string; port: number; hostId?: string; soundcard?: string; outputPath?: string; outputDev?: number; confirmedTone?: boolean }`
  - `interface PhysicalOutputView extends PhysicalOutput { inUseBy: { id: string; name: string } | null }`
  - `class OutputSelectionError extends Error`
  - `export function buildEnvContent(instance)`, `export function buildServiceContent(instance)`
  - `new SnapclientInstanceService(alsaRoot = '/', stateDir = LAUNCH_STATE_DIR)`; methods `listOutputs(): Promise<PhysicalOutputView[]>`, `listInstances(): Promise<SnapclientInstanceView[]>`, `createInstance(data: InstanceInput): Promise<SnapclientInstanceView>`, `updateInstance(id, data: Partial<InstanceInput>): Promise<SnapclientInstanceView | null>`.
- Produces (shared, `shared/snapclientInstances.ts`): `LaunchStatus`, `LastStart`, `PhysicalOutput` (with `inUseBy`), updated `SnapclientInstance`, `CreateSnapclientInstanceInput`, `TestOutputToneInput`, `ToneResult`.

- [ ] **Step 1: Write the failing tests**

Append to `server/src/services/snapclientInstances.test.ts` (it already has `stubAllPlatformCalls`, `Call`, `uniqueName`, `db`). Add these imports next to the existing ones at the top of the file:

```ts
import { SnapclientInstanceService, OutputSelectionError, buildEnvContent, buildServiceContent } from '../services/snapclientInstances';
import { FakeAlsa } from '../test-support/fakeAlsa';
import { LAUNCHER_PATH } from '../services/snapclientOutputs';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs';
```

Then append:

```ts
// ============================================================================
// Physical output ports (docs/superpowers/specs/2026-12-02-physical-output-paths-design.md)
// ============================================================================

const APPLE = 'USB-C to 3.5mm Headphone Jack Adapter';
const PORT_A = 'pci-0000:00:14.0-usb-0:1.2:1.0';
const PORT_B = 'pci-0000:00:14.0-usb-0:1.3:1.0';

function twoDacs(): FakeAlsa {
  return new FakeAlsa()
    .addCard({ number: 1, id: 'A', name: APPLE, playback: [{ device: 0, name: 'USB Audio' }] })
    .addCard({ number: 2, id: 'A_1', name: APPLE, playback: [{ device: 0, name: 'USB Audio' }] })
    .link(PORT_A, 1)
    .link(PORT_A.replace('-usb-', '-usbv2-'), 1)
    .link(PORT_B, 2);
}

const legacyInstance = {
  id: '11111111-2222-3333-4444-555555555555',
  name: 'Spa 1',
  host: '192.168.1.10',
  port: 1704,
  soundcard: 'hw:CARD=A,DEV=0',
  hostId: null,
  instanceNum: 3,
  enabled: true,
  outputPath: null,
  outputDev: null,
};

test('legacy instance: env file is exactly what it was before physical ports', () => {
  assert.equal(
    buildEnvContent(legacyInstance),
    '# Snapclient instance: Spa 1\nSNAPCLIENT_OPTS="-h 192.168.1.10 -p 1704 -s hw:CARD=A,DEV=0 --hostID 11111111-2222-3333-4444-555555555555 --instance 3"\n',
  );
});

test('legacy instance: unit file is exactly what it was before physical ports', () => {
  assert.equal(
    buildServiceContent(legacyInstance),
    `[Unit]
Description=Snapcast client - Spa 1
After=network-online.target sound.target
Wants=network-online.target

[Service]
Type=simple
EnvironmentFile=/etc/snapclient-manager/11111111-2222-3333-4444-555555555555.env
ExecStart=/usr/bin/snapclient $SNAPCLIENT_OPTS
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
`,
  );
});

test('physical instance: env has the port and no -s; keeps --hostID and --instance', () => {
  const env = buildEnvContent({ ...legacyInstance, hostId: 'spa-1', outputPath: PORT_A, outputDev: 0 });
  assert.equal(
    env,
    `# Snapclient instance: Spa 1\nSNAPCLIENT_OPTS="-h 192.168.1.10 -p 1704 --hostID spa-1 --instance 3"\nSNAPCLIENT_OUTPUT_PATH="${PORT_A}"\nSNAPCLIENT_OUTPUT_DEV="0"\n`,
  );
});

test('physical instance: unit runs the launcher with a preserved runtime directory', () => {
  const unit = buildServiceContent({ ...legacyInstance, outputPath: PORT_A, outputDev: 0 });
  assert.match(unit, new RegExp(`^ExecStart=${LAUNCHER_PATH.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm'));
  assert.match(unit, /^RuntimeDirectory=snapclient-manager\/11111111-2222-3333-4444-555555555555$/m);
  assert.match(unit, /^RuntimeDirectoryPreserve=yes$/m);
  assert.match(unit, /^Restart=on-failure$/m);
  assert.doesNotMatch(unit, /\/usr\/bin\/snapclient/);
});

function makeService(alsa: FakeAlsa, stateDir = mkdtempSync(path.join(os.tmpdir(), 'state-'))) {
  return { service: new SnapclientInstanceService(alsa.root, stateDir), stateDir };
}

test('createInstance() with a physical port stores the canonical path, DEV and current PCM', async () => {
  const alsa = twoDacs();
  const { service } = makeService(alsa);
  const calls: Call[] = [];
  const restore = stubAllPlatformCalls(calls);
  try {
    const inst = await service.createInstance({
      name: uniqueName('zone'), host: '127.0.0.1', port: 1704,
      outputPath: PORT_A.replace('-usb-', '-usbv2-'), outputDev: 0, confirmedTone: true,
    });
    const row = db.prepare('SELECT * FROM snapclient_instances WHERE id = ?').get(inst.id) as any;
    assert.equal(row.output_path, PORT_A);
    assert.equal(row.output_dev, 0);
    assert.equal(row.soundcard, 'hw:1,0');
    assert.equal(inst.outputPort, 'USB 1.2');
    const env = calls.find(c => c.kind === 'files.installPrivilegedFile' && c.args[0].endsWith('.env'));
    assert.match(env!.args[1], /SNAPCLIENT_OUTPUT_PATH="pci-0000:00:14.0-usb-0:1.2:1.0"/);
    // Tests share one DB: delete what each test creates so ports stay free.
    await service.deleteInstance(inst.id);
  } finally {
    restore();
    alsa.cleanup();
  }
});

test('createInstance() with a physical port is rejected without the tone confirmation', async () => {
  const alsa = twoDacs();
  const { service } = makeService(alsa);
  const calls: Call[] = [];
  const restore = stubAllPlatformCalls(calls);
  try {
    await assert.rejects(
      service.createInstance({ name: uniqueName('zone'), host: '127.0.0.1', port: 1704, outputPath: PORT_A, outputDev: 0 }),
      OutputSelectionError,
    );
    assert.equal(calls.length, 0);
  } finally {
    restore();
    alsa.cleanup();
  }
});

test('createInstance() rejects a port that is not connected or not a playback PCM', async () => {
  const alsa = twoDacs();
  const { service } = makeService(alsa);
  const restore = stubAllPlatformCalls([]);
  try {
    await assert.rejects(
      service.createInstance({ name: uniqueName('zone'), host: '127.0.0.1', port: 1704, outputPath: 'pci-0000:00:14.0-usb-0:9.9:1.0', outputDev: 0, confirmedTone: true }),
      /not connected/,
    );
    await assert.rejects(
      service.createInstance({ name: uniqueName('zone'), host: '127.0.0.1', port: 1704, outputPath: PORT_A, outputDev: 7, confirmedTone: true }),
      /not connected/,
    );
    await assert.rejects(
      service.createInstance({ name: uniqueName('zone'), host: '127.0.0.1', port: 1704, outputPath: '../controlC1', outputDev: 0, confirmedTone: true }),
      OutputSelectionError,
    );
  } finally {
    restore();
    alsa.cleanup();
  }
});

test('createInstance() rejects a port already used by another instance', async () => {
  const alsa = twoDacs();
  const { service } = makeService(alsa);
  const restore = stubAllPlatformCalls([]);
  try {
    const first = await service.createInstance({ name: uniqueName('zone'), host: '127.0.0.1', port: 1704, outputPath: PORT_B, outputDev: 0, confirmedTone: true });
    await assert.rejects(
      service.createInstance({ name: uniqueName('zone'), host: '127.0.0.1', port: 1704, outputPath: PORT_B, outputDev: 0, confirmedTone: true }),
      new RegExp(`already used by ${first.name}`),
    );
    await service.deleteInstance(first.id);
  } finally {
    restore();
    alsa.cleanup();
  }
});

test('switching a legacy instance to a port keeps host_id and instance_num', async () => {
  const alsa = twoDacs();
  const { service } = makeService(alsa);
  const calls: Call[] = [];
  const restore = stubAllPlatformCalls(calls);
  try {
    const legacy = await service.createInstance({ name: uniqueName('legacy'), host: '127.0.0.1', port: 1704, soundcard: 'hw:CARD=Zz,DEV=0', hostId: 'living-room' });
    const before = db.prepare('SELECT * FROM snapclient_instances WHERE id = ?').get(legacy.id) as any;

    await assert.rejects(service.updateInstance(legacy.id, { outputPath: PORT_A, outputDev: 0 }), OutputSelectionError);

    const updated = await service.updateInstance(legacy.id, { outputPath: PORT_A, outputDev: 0, confirmedTone: true });
    const after = db.prepare('SELECT * FROM snapclient_instances WHERE id = ?').get(legacy.id) as any;
    assert.equal(after.host_id, 'living-room');
    assert.equal(after.instance_num, before.instance_num);
    assert.equal(after.output_path, PORT_A);
    assert.equal(updated!.hostId, 'living-room');
    assert.equal(updated!.instanceNum, before.instance_num);
    const env = calls.filter(c => c.kind === 'files.installPrivilegedFile' && c.args[0].endsWith('.env')).pop();
    assert.match(env!.args[1], /--hostID living-room --instance \d+"/);
    assert.ok(calls.some(c => c.kind === 'systemd.control' && c.args[1] === 'restart'));
    await service.deleteInstance(legacy.id);
  } finally {
    restore();
    alsa.cleanup();
  }
});

test('editing name/host of a physical instance needs no new confirmation and keeps the port', async () => {
  const alsa = twoDacs();
  const { service } = makeService(alsa);
  const restore = stubAllPlatformCalls([]);
  try {
    const inst = await service.createInstance({ name: uniqueName('zone'), host: '127.0.0.1', port: 1704, outputPath: PORT_A, outputDev: 0, confirmedTone: true });
    const updated = await service.updateInstance(inst.id, { name: 'Renamed', host: '10.0.0.2', outputPath: PORT_A, outputDev: 0 });
    assert.equal(updated!.name, 'Renamed');
    assert.equal(updated!.outputPath, PORT_A);
    // An unplugged DAC must not block editing other fields.
    alsa.unlink(PORT_A).unlink(PORT_A.replace('-usb-', '-usbv2-'));
    const again = await service.updateInstance(inst.id, { name: 'Renamed again' });
    assert.equal(again!.outputPath, PORT_A);
    await service.deleteInstance(inst.id);
  } finally {
    restore();
    alsa.cleanup();
  }
});

test('legacy instance edits keep working without a port', async () => {
  const alsa = twoDacs();
  const { service } = makeService(alsa);
  const restore = stubAllPlatformCalls([]);
  try {
    const legacy = await service.createInstance({ name: uniqueName('legacy'), host: '127.0.0.1', port: 1704, soundcard: 'hw:CARD=A,DEV=0' });
    const updated = await service.updateInstance(legacy.id, { name: 'Still legacy' });
    assert.equal(updated!.outputPath, null);
    assert.equal(updated!.soundcard, 'hw:CARD=A,DEV=0');
    await service.deleteInstance(legacy.id);
  } finally {
    restore();
    alsa.cleanup();
  }
});

test('listOutputs() marks ports used by physical and legacy instances', async () => {
  const alsa = twoDacs();
  const { service } = makeService(alsa);
  const restore = stubAllPlatformCalls([]);
  try {
    const physical = await service.createInstance({ name: uniqueName('phys'), host: '127.0.0.1', port: 1704, outputPath: PORT_A, outputDev: 0, confirmedTone: true });
    const legacy = await service.createInstance({ name: uniqueName('legacy'), host: '127.0.0.1', port: 1704, soundcard: 'hw:CARD=A_1,DEV=0' });
    const outputs = await service.listOutputs();
    assert.deepEqual(outputs.find(o => o.path === PORT_A)!.inUseBy, { id: physical.id, name: physical.name });
    assert.deepEqual(outputs.find(o => o.path === PORT_B)!.inUseBy, { id: legacy.id, name: legacy.name });
    await service.deleteInstance(physical.id);
    await service.deleteInstance(legacy.id);
  } finally {
    restore();
    alsa.cleanup();
  }
});

test('listInstances() reports last start, port label and mixer card', async () => {
  const alsa = twoDacs();
  const { service, stateDir } = makeService(alsa);
  const restore = stubAllPlatformCalls([]);
  try {
    const inst = await service.createInstance({ name: uniqueName('zone'), host: '127.0.0.1', port: 1704, outputPath: PORT_B, outputDev: 0, confirmedTone: true });
    mkdirSync(path.join(stateDir, inst.id), { recursive: true });
    writeFileSync(path.join(stateDir, inst.id, 'state'), `status=running\npath=${PORT_B}\ndev=0\npcm=hw:2,0\nat=2026-12-02T14:32:00Z\n`);
    const legacy = await service.createInstance({ name: uniqueName('legacy'), host: '127.0.0.1', port: 1704, soundcard: 'hw:CARD=PCH,DEV=0' });

    const views = await service.listInstances();
    const v = views.find(x => x.id === inst.id)!;
    assert.equal(v.outputPort, 'USB 1.3');
    assert.equal(v.lastStart?.pcm, 'hw:2,0');
    assert.equal(v.mixerCard, '2');
    const l = views.find(x => x.id === legacy.id)!;
    assert.equal(l.outputPort, null);
    assert.equal(l.lastStart, null);
    assert.equal(l.mixerCard, 'PCH');
    await service.deleteInstance(inst.id);
    await service.deleteInstance(legacy.id);
  } finally {
    restore();
    alsa.cleanup();
    rmSync(stateDir, { recursive: true, force: true });
  }
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `cd server && LOG_LEVEL=silent node --test --require ts-node/register src/services/snapclientInstances.test.ts`
Expected: FAIL (`buildEnvContent` / `OutputSelectionError` not exported, `output_path` column missing).

- [ ] **Step 3: Add migration 8**

In `server/src/database/migrations.ts`, append to the `migrations` array after version 7:

```ts
  {
    version: 8,
    name: 'snapclient_instances.output_path/output_dev (physical output ports)',
    isApplied: db =>
      columnExists(db, 'snapclient_instances', 'output_path') && columnExists(db, 'snapclient_instances', 'output_dev'),
    // NULL in both = legacy instance that keeps its hw:CARD=<id> soundcard.
    // No backfill: an ID like A_1 may already point at a different DAC than
    // the user set up, so only the user can pick the port.
    up: db => {
      db.exec(`
        ALTER TABLE snapclient_instances ADD COLUMN output_path TEXT;
        ALTER TABLE snapclient_instances ADD COLUMN output_dev INTEGER;
      `);
    },
  },
```

- [ ] **Step 4: Update shared types**

In `shared/snapclientInstances.ts`, replace the `SnapclientInstance` interface and `CreateSnapclientInstanceInput` interface, and add the new types:

```ts
export type LaunchStatus = 'running' | 'exited' | 'missing' | 'invalid' | 'not-playback' | 'lost';

/** What server/scripts/snapclient-launch.sh wrote on the instance's last start. */
export interface LastStart {
  status: LaunchStatus;
  path: string;
  port: string;
  dev: number | null;
  pcm: string | null;
  at: string | null;
}

export interface SnapclientInstance {
  id: string;
  name: string;
  host: string;
  port: number;
  /** Legacy `hw:CARD=<id>,DEV=<n>`; for physical-port instances the PCM at save time (informational). */
  soundcard: string;
  hostId: string | null;
  instanceNum: number;
  enabled: boolean;
  status: string;
  /** Link name under /dev/snd/by-path, or null for a legacy instance. */
  outputPath: string | null;
  outputDev: number | null;
  /** Short label for outputPath, e.g. "USB 1.2". */
  outputPort: string | null;
  lastStart: LastStart | null;
  /** Card to pass to the ALSA mixer endpoints, or null when the DAC is missing. */
  mixerCard: string | null;
}

/** As returned by GET /api/snapclient-instances/outputs. */
export interface PhysicalOutput {
  path: string;
  port: string;
  cardNumber: number;
  cardId: string;
  cardName: string;
  device: number;
  deviceName: string;
  /** Current hw:<card>,<dev>; changes between boots. */
  pcm: string;
  inUseBy: { id: string; name: string } | null;
}

export interface CreateSnapclientInstanceInput {
  name: string;
  host: string;
  port: number;
  hostId?: string;
  /** Legacy name-based output; kept for API clients. The UI always sends outputPath/outputDev. */
  soundcard?: string;
  outputPath?: string;
  outputDev?: number;
  /** Must be true to save a new or changed physical port. */
  confirmedTone?: boolean;
}

/** Request body for POST /api/snapclient-instances/outputs/tone. */
export interface TestOutputToneInput {
  outputPath: string;
  outputDev: number;
}

/** Response of the tone endpoints. */
export interface ToneResult {
  pcm: string;
}
```

Keep `AlsaControl`, `AudioDevice`, `SnapclientControlAction`, `UpdateSnapclientInstanceInput`, `SetAlsaVolumeInput`, `ControlSnapclientInstanceParams` unchanged.

- [ ] **Step 5: Implement the service changes**

In `server/src/services/snapclientInstances.ts`:

5a. Imports — replace `import { isAudioOutputDevice } from './snapclientOutputs';` (added in Task 2) with:

```ts
import {
  canonicalOutputPath,
  cardNumberForId,
  cardNumberForPath,
  isAudioOutputDevice,
  isValidOutputPath,
  LAUNCH_STATE_DIR,
  LAUNCHER_PATH,
  listPhysicalOutputs,
  portLabel,
  readLaunchState,
  type LastStart,
  type PhysicalOutput,
} from './snapclientOutputs';
```

5b. Types — replace the `SnapclientInstance` interface with:

```ts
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
  status?: string;
}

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

type StoredInstance = Omit<SnapclientInstance, 'status'>;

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
  };
}

function isPhysical(instance: StoredInstance): instance is StoredInstance & { outputPath: string; outputDev: number } {
  return instance.outputPath !== null && instance.outputDev !== null;
}

const LEGACY_SOUNDCARD = /^hw:CARD=([^,]+),DEV=(\d+)$/;
```

5c. Replace `buildServiceContent` and `buildEnvContent` with exported versions (legacy branches byte-for-byte unchanged):

```ts
export function buildServiceContent(instance: StoredInstance): string {
  if (isPhysical(instance)) {
    // The launcher resolves the port to hw:N,D on every start (boot,
    // manual start, systemd's automatic restart). RuntimeDirectory holds
    // its state file; Preserve keeps it after a failure so the panel can
    // show why the instance is not playing.
    return `[Unit]
Description=Snapcast client - ${instance.name}
After=network-online.target sound.target
Wants=network-online.target

[Service]
Type=simple
EnvironmentFile=${envFileName(instance.id)}
RuntimeDirectory=snapclient-manager/${instance.id}
RuntimeDirectoryPreserve=yes
ExecStart=${LAUNCHER_PATH}
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
`;
  }
  return `[Unit]
Description=Snapcast client - ${instance.name}
After=network-online.target sound.target
Wants=network-online.target

[Service]
Type=simple
EnvironmentFile=${envFileName(instance.id)}
ExecStart=/usr/bin/snapclient $SNAPCLIENT_OPTS
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
`;
}

export function buildEnvContent(instance: StoredInstance): string {
  // Always set --hostID (user-provided or instance's own unique DB id) so each
  // instance registers as a distinct client on the snapserver even on the same machine.
  // Always set --instance N so the snapserver shows the correct instance number.
  const hostId = instance.hostId || instance.id;
  if (isPhysical(instance)) {
    const opts = `-h ${instance.host} -p ${instance.port} --hostID ${hostId} --instance ${instance.instanceNum}`;
    return `# Snapclient instance: ${instance.name}\nSNAPCLIENT_OPTS="${opts}"\nSNAPCLIENT_OUTPUT_PATH="${instance.outputPath}"\nSNAPCLIENT_OUTPUT_DEV="${instance.outputDev}"\n`;
  }
  const opts = `-h ${instance.host} -p ${instance.port} -s ${instance.soundcard} --hostID ${hostId} --instance ${instance.instanceNum}`;
  return `# Snapclient instance: ${instance.name}\nSNAPCLIENT_OPTS="${opts}"\n`;
}
```

5d. Class constructor and helpers — add at the top of `class SnapclientInstanceService`:

```ts
  constructor(
    private readonly alsaRoot = '/',
    private readonly stateDir = LAUNCH_STATE_DIR,
  ) {}

  /** Physical ports with the instance using each one, if any. */
  async listOutputs(): Promise<PhysicalOutputView[]> {
    const outputs = await listPhysicalOutputs(this.alsaRoot);
    const rows = (db.prepare('SELECT * FROM snapclient_instances ORDER BY created_at ASC').all() as any[]).map(rowToInstance);
    const legacyCards = new Map<string, number | null>();
    for (const inst of rows) {
      const m = LEGACY_SOUNDCARD.exec(inst.soundcard);
      if (!isPhysical(inst) && m && !legacyCards.has(m[1])) {
        legacyCards.set(m[1], await cardNumberForId(m[1], this.alsaRoot));
      }
    }
    return outputs.map(o => {
      const user = rows.find(inst => {
        if (isPhysical(inst)) {
          return canonicalOutputPath(inst.outputPath) === canonicalOutputPath(o.path) && inst.outputDev === o.device;
        }
        const m = LEGACY_SOUNDCARD.exec(inst.soundcard);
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
    if (data.outputPath === undefined) {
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
    if (isPhysical(instance)) {
      const n = await cardNumberForPath(instance.outputPath, this.alsaRoot);
      mixerCard = n === null ? null : String(n);
    } else {
      mixerCard = LEGACY_SOUNDCARD.exec(instance.soundcard)?.[1] ?? null;
    }
    return {
      ...instance,
      status: (await this.getInstanceStatus(instance.id)) ?? 'unknown',
      outputPort: isPhysical(instance) ? portLabel(instance.outputPath) : null,
      lastStart: isPhysical(instance) ? await readLaunchState(instance.id, this.stateDir) : null,
      mixerCard,
    };
  }
```

5e. Replace `writeFiles`' parameter type `Omit<SnapclientInstance, 'status'>` with `StoredInstance` (body unchanged).

5f. Replace `listInstances`, `createInstance` and `updateInstance` with:

```ts
  async listInstances(): Promise<SnapclientInstanceView[]> {
    const rows = db.prepare('SELECT * FROM snapclient_instances ORDER BY created_at ASC').all() as any[];
    return Promise.all(rows.map(r => this.toView(rowToInstance(r))));
  }

  async createInstance(data: InstanceInput): Promise<SnapclientInstanceView> {
    const output = await this.chooseOutput(data, null);
    // randomUUID() (Task 8): the previous `inst-${Date.now()}` scheme could
    // collide when two instances were created within the same millisecond,
    // or across a clock change. Existing `inst-<timestamp>` ids keep working.
    const id = randomUUID();
    const instanceNum = this.getNextInstanceNum();
    db.prepare(
      'INSERT INTO snapclient_instances (id, name, host, port, soundcard, host_id, instance_num, output_path, output_dev) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(id, data.name, data.host, data.port, output.soundcard, data.hostId || null, instanceNum, output.outputPath, output.outputDev);

    const instance: StoredInstance = {
      id,
      name: data.name,
      host: data.host || '127.0.0.1',
      port: data.port || 1704,
      soundcard: output.soundcard,
      hostId: data.hostId || null,
      instanceNum,
      enabled: true,
      outputPath: output.outputPath,
      outputDev: output.outputDev,
    };

    await this.writeFiles(instance);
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
    const output = await this.chooseOutput(data, current);

    // host_id and instance_num identify this client on the snapserver;
    // changing the output never touches them.
    const updated: StoredInstance = {
      ...current,
      name: data.name ?? current.name,
      host: data.host ?? current.host,
      port: data.port ?? current.port,
      hostId: data.hostId !== undefined ? data.hostId : current.hostId,
      soundcard: output.soundcard,
      outputPath: output.outputPath,
      outputDev: output.outputDev,
    };

    db.prepare(
      'UPDATE snapclient_instances SET name=?, host=?, port=?, soundcard=?, host_id=?, output_path=?, output_dev=? WHERE id=?'
    ).run(updated.name, updated.host, updated.port, updated.soundcard, updated.hostId, updated.outputPath, updated.outputDev, id);

    await this.writeFiles(updated);
    const unit = unitName(id);
    assertValidUnitName(unit);
    await systemdControl(unit, 'restart').catch(() => {});

    return this.toView(updated);
  }
```

- [ ] **Step 6: Run the tests to verify they pass**

Run: `cd server && LOG_LEVEL=silent node --test --require ts-node/register src/services/snapclientInstances.test.ts src/database/migrations.test.ts`
Expected: all PASS (existing tests included; they create legacy instances with `soundcard`).

Then: `cd server && npm run build`. Expected: no errors. (The create route still passes the old schema's output, which has a required `soundcard`; that is assignable to `InstanceInput`, so the route compiles until Task 5 changes it.)

- [ ] **Step 7: Commit**

```bash
git add server/src/database/migrations.ts shared/snapclientInstances.ts server/src/services/snapclientInstances.ts server/src/services/snapclientInstances.test.ts
git commit -m "feat(snapclient): bind instances to physical ALSA ports" -m "Instances can store a /dev/snd/by-path port and PCM number. Their unit runs snapclient-launch.sh, which resolves the port on every start. Legacy instances keep their exact unit and env file; switching keeps the host ID and instance number." -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 4: Test tone through the resolved output

**Files:**
- Modify: `server/src/platform/exec.ts` (`input?: string | Buffer`)
- Modify: `server/src/services/snapclientInstances.ts` (tone methods)
- Modify: `server/src/services/snapclientInstances.test.ts` (append tests)

**Interfaces:**
- Consumes: `LAUNCHER_PATH`, `buildToneSamples`, `TONE`, `portLabel`, `isValidOutputPath`, `canonicalOutputPath` (Task 2); `listOutputs`, `getRow`, `rowToInstance`, `isPhysical` (Task 3).
- Produces: `class ToneError extends Error { pcm: string | null }`; service methods `testInstanceTone(id: string): Promise<{ pcm: string } | null>` (null = not found) and `testOutputTone(outputPath: string, outputDev: number): Promise<{ pcm: string }>`; both throw `ToneError` on failure.

- [ ] **Step 1: Write the failing tests**

Append to `server/src/services/snapclientInstances.test.ts`; add `ToneError` to the import from `'../services/snapclientInstances'`:

```ts
// The tone must use the launcher's own resolution, so `sh` runs for real
// against the fake tree; only `aplay` is stubbed.
function stubAplay(calls: Call[], result: { stderr?: string; fail?: boolean } = {}): () => void {
  const realRun = execModule.run;
  return stubModuleFn(execModule, 'run', async (bin: string, args: string[], opts: any) => {
    if (bin !== 'aplay') return realRun(bin, args, opts);
    calls.push({ kind: 'exec.run', args: [bin, args, opts] });
    if (result.fail) throw new execModule.ExecError('aplay', args, 1, '', result.stderr ?? '');
    return { stdout: '', stderr: '' };
  });
}

test('testOutputTone() plays on the PCM the launcher resolves, with the tone samples', async () => {
  const alsa = twoDacs();
  const { service } = makeService(alsa);
  const calls: Call[] = [];
  const restore = stubAplay(calls);
  try {
    const result = await service.testOutputTone(PORT_B, 0);
    assert.deepEqual(result, { pcm: 'hw:2,0' });
    const [bin, args, opts] = calls[0].args;
    assert.equal(bin, 'aplay');
    assert.deepEqual(args, ['-q', '-t', 'raw', '-D', 'hw:2,0', '-f', 'S16_LE', '-r', '48000', '-c', '2', '-']);
    assert.ok(Buffer.isBuffer(opts.input));
    assert.equal(opts.input.length, 48000 * 2 * 2);
    assert.equal(opts.timeoutMs, 10_000);
  } finally {
    restore();
    alsa.cleanup();
  }
});

test('testOutputTone() follows the port after the card number changes', async () => {
  const alsa = twoDacs();
  const { service } = makeService(alsa);
  const calls: Call[] = [];
  const restore = stubAplay(calls);
  try {
    alsa.removeCard(2).addCard({ number: 0, id: 'A_1', name: APPLE, playback: [{ device: 0, name: 'USB Audio' }] }).link(PORT_B, 0);
    assert.deepEqual(await service.testOutputTone(PORT_B, 0), { pcm: 'hw:0,0' });
  } finally {
    restore();
    alsa.cleanup();
  }
});

test('testOutputTone() names the missing port and never plays elsewhere', async () => {
  const alsa = twoDacs();
  const { service } = makeService(alsa);
  const calls: Call[] = [];
  const restore = stubAplay(calls);
  try {
    await assert.rejects(service.testOutputTone('pci-0000:00:14.0-usb-0:9.9:1.0', 0), (err: any) => {
      assert.ok(err instanceof ToneError);
      assert.match(err.message, /USB 9\.9/);
      assert.match(err.message, /not connected/);
      return true;
    });
    await assert.rejects(service.testOutputTone('../controlC1', 0), ToneError);
    assert.equal(calls.length, 0);
  } finally {
    restore();
    alsa.cleanup();
  }
});

test('busy device: aplay error is shown with a hint', async () => {
  const alsa = twoDacs();
  const { service } = makeService(alsa);
  const restore = stubAplay([], { fail: true, stderr: 'aplay: main:831: audio open error: Device or resource busy' });
  try {
    await assert.rejects(service.testOutputTone(PORT_A, 0), (err: any) => {
      assert.ok(err instanceof ToneError);
      assert.equal(err.pcm, 'hw:1,0');
      assert.match(err.message, /Device or resource busy/);
      assert.match(err.message, /stop the instance/i);
      return true;
    });
  } finally {
    restore();
    alsa.cleanup();
  }
});

test('testInstanceTone(): physical instance uses the launcher, legacy uses its saved name', async () => {
  const alsa = twoDacs();
  const { service } = makeService(alsa);
  const platform = stubAllPlatformCalls([]);
  let physicalId = '';
  let legacyId = '';
  try {
    physicalId = (await service.createInstance({ name: uniqueName('zone'), host: '127.0.0.1', port: 1704, outputPath: PORT_A, outputDev: 0, confirmedTone: true })).id;
    legacyId = (await service.createInstance({ name: uniqueName('legacy'), host: '127.0.0.1', port: 1704, soundcard: 'hw:CARD=A_1,DEV=0' })).id;
  } finally {
    platform();
  }
  const calls: Call[] = [];
  const restore = stubAplay(calls);
  try {
    assert.deepEqual(await service.testInstanceTone(physicalId), { pcm: 'hw:1,0' });
    assert.deepEqual(await service.testInstanceTone(legacyId), { pcm: 'hw:CARD=A_1,DEV=0' });
    assert.equal(await service.testInstanceTone('no-such-id'), null);
    assert.deepEqual(calls.map(c => c.args[1][4]), ['hw:1,0', 'hw:CARD=A_1,DEV=0']);
  } finally {
    restore();
    const cleanupStubs = stubAllPlatformCalls([]);
    await service.deleteInstance(physicalId);
    await service.deleteInstance(legacyId);
    cleanupStubs();
    alsa.cleanup();
  }
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `cd server && LOG_LEVEL=silent node --test --require ts-node/register src/services/snapclientInstances.test.ts`
Expected: FAIL (`testOutputTone is not a function`, `ToneError` undefined).

- [ ] **Step 3: Allow Buffer input in `run()`**

In `server/src/platform/exec.ts`, change the `RunOptions.input` field to:

```ts
  /** Optional data written to the child's stdin, then stdin is closed (EOF). */
  input?: string | Buffer;
```

No other change is needed: `child.stdin.write()` accepts both.

- [ ] **Step 4: Implement the tone**

In `server/src/services/snapclientInstances.ts`:

Add `ExecError` to the `../platform/exec` import:

```ts
import { run, needsSudo, ExecError } from '../platform/exec';
```

Add `buildToneSamples` and `TONE` to the `./snapclientOutputs` import list.

Add after `OutputSelectionError`:

```ts
/** A test tone that could not play; `pcm` is set once the output resolved. */
export class ToneError extends Error {
  constructor(message: string, readonly pcm: string | null = null) {
    super(message);
    this.name = 'ToneError';
  }
}
```

Add these methods to the class (after `toView`):

```ts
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
        const hint = /busy/i.test(message) ? ' Stop the instance that uses this output to test it.' : '';
        throw new ToneError(`${message}${hint}`, pcm);
      }
      throw err;
    }
  }

  /** Tone on an instance's own output. `null` if the instance does not exist. */
  async testInstanceTone(id: string): Promise<{ pcm: string } | null> {
    const row = this.getRow(id);
    if (!row) return null;
    const instance = rowToInstance(row);
    const pcm = isPhysical(instance)
      ? await this.resolvePcm(instance.outputPath, instance.outputDev)
      : instance.soundcard;
    await this.playTone(pcm);
    return { pcm };
  }

  /** Tone on a port before saving it. Only plain by-path names are accepted. */
  async testOutputTone(outputPath: string, outputDev: number): Promise<{ pcm: string }> {
    if (!isValidOutputPath(outputPath) || !Number.isInteger(outputDev) || outputDev < 0) {
      throw new ToneError('Invalid output port.');
    }
    const pcm = await this.resolvePcm(canonicalOutputPath(outputPath), outputDev);
    await this.playTone(pcm);
    return { pcm };
  }
```

- [ ] **Step 5: Run the tests to verify they pass**

Run: `cd server && LOG_LEVEL=silent node --test --require ts-node/register src/services/snapclientInstances.test.ts src/platform/exec.test.ts`
Expected: all PASS.

- [ ] **Step 6: Commit**

```bash
git add server/src/platform/exec.ts server/src/services/snapclientInstances.ts server/src/services/snapclientInstances.test.ts
git commit -m "feat(snapclient): play a test tone on the resolved output" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 5: Routes and schemas

**Files:**
- Modify: `server/src/schemas/snapclientInstances.ts`
- Modify: `server/src/routes/snapclientInstances.ts`
- Create: `server/src/routes/snapclientInstances.test.ts`

**Interfaces:**
- Consumes: `snapclientInstanceService.listOutputs/createInstance/updateInstance/testInstanceTone/testOutputTone`, `OutputSelectionError`, `ToneError` (Tasks 3–4); shared `CreateSnapclientInstanceInput`, `TestOutputToneInput`.
- Produces HTTP API:
  - `GET /api/snapclient-instances/outputs` → `200 { outputs: PhysicalOutput[] }`
  - `POST /api/snapclient-instances/outputs/tone` body `{ outputPath: string, outputDev: number }` → `200 { pcm }` | `400` invalid body | `409 { error, pcm }` tone failed
  - `POST /api/snapclient-instances/:id/tone` → `200 { pcm }` | `404` | `409 { error, pcm }`
  - `POST /api/snapclient-instances` and `PUT /:id` → `400 { error }` on `OutputSelectionError`

- [ ] **Step 1: Write the failing route tests**

`server/src/routes/snapclientInstances.test.ts`:

```ts
// eslint-disable-next-line @typescript-eslint/ban-ts-comment -- same ts-node parameter-type bug as services/snapclientInstances.test.ts
// @ts-nocheck
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'http';
import jwt from 'jsonwebtoken';
import * as path from 'path';
import * as os from 'os';

process.env.DB_PATH = path.join(os.tmpdir(), `snapclient-routes-test-${process.pid}-${Date.now()}.db`);
process.env.JWT_SECRET = 'test-only-fixed-secret-for-snapclient-routes';

import router from './snapclientInstances';
import db from '../database';
import { snapclientInstanceService, OutputSelectionError, ToneError } from '../services/snapclientInstances';

const ADMIN_ID = Number(
  db.prepare('INSERT INTO users (username, password, role, token_version) VALUES (?, ?, ?, 0)').run('admin', 'x', 'admin').lastInsertRowid,
);
const token = jwt.sign({ id: ADMIN_ID, username: 'admin', role: 'admin', tokenVersion: 0 }, process.env.JWT_SECRET!, { expiresIn: '1h' });

const app = express();
app.use(express.json());
app.use('/api/snapclient-instances', router);

let server: http.Server;
let baseUrl = '';
test.before(async () => {
  await new Promise<void>(resolve => {
    server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
      resolve();
    });
  });
});
test.after(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
});

async function call(method: string, urlPath: string, body?: unknown) {
  const res = await fetch(`${baseUrl}/api/snapclient-instances${urlPath}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

function stub(key: string, impl: (...args: any[]) => any): () => void {
  const original = (snapclientInstanceService as any)[key];
  (snapclientInstanceService as any)[key] = impl;
  return () => {
    (snapclientInstanceService as any)[key] = original;
  };
}

test('GET /outputs lists physical outputs', async () => {
  const restore = stub('listOutputs', async () => [{ path: 'p', port: 'USB 1.2', pcm: 'hw:1,0', inUseBy: null }]);
  try {
    const r = await call('GET', '/outputs');
    assert.equal(r.status, 200);
    assert.equal(r.body.outputs[0].port, 'USB 1.2');
  } finally {
    restore();
  }
});

test('POST /outputs/tone is not swallowed by /:id/:action and returns the PCM', async () => {
  const restore = stub('testOutputTone', async (p: string, d: number) => ({ pcm: `hw:2,${d}`, p }));
  try {
    const r = await call('POST', '/outputs/tone', { outputPath: 'pci-0000:00:14.0-usb-0:1.2:1.0', outputDev: 0 });
    assert.equal(r.status, 200);
    assert.equal(r.body.pcm, 'hw:2,0');
  } finally {
    restore();
  }
});

test('POST /outputs/tone validates the body', async () => {
  const r = await call('POST', '/outputs/tone', { outputPath: '', outputDev: -1 });
  assert.equal(r.status, 400);
});

test('POST /outputs/tone maps ToneError to 409 with the PCM', async () => {
  const restore = stub('testOutputTone', async () => {
    throw new ToneError('Device or resource busy. Stop the instance that uses this output to test it.', 'hw:1,0');
  });
  try {
    const r = await call('POST', '/outputs/tone', { outputPath: 'x', outputDev: 0 });
    assert.equal(r.status, 409);
    assert.match(r.body.error, /busy/);
    assert.equal(r.body.pcm, 'hw:1,0');
  } finally {
    restore();
  }
});

test('POST /:id/tone: 200, 404 and 409', async () => {
  let restore = stub('testInstanceTone', async (id: string) => (id === 'known' ? { pcm: 'hw:3,0' } : null));
  try {
    assert.deepEqual((await call('POST', '/known/tone')).body, { pcm: 'hw:3,0' });
    assert.equal((await call('POST', '/unknown/tone')).status, 404);
  } finally {
    restore();
  }
  restore = stub('testInstanceTone', async () => {
    throw new ToneError('USB 1.2: output port x is not connected');
  });
  try {
    const r = await call('POST', '/known/tone');
    assert.equal(r.status, 409);
    assert.match(r.body.error, /not connected/);
  } finally {
    restore();
  }
});

test('POST / accepts a physical output and maps OutputSelectionError to 400', async () => {
  let received: any = null;
  let restore = stub('createInstance', async (data: any) => {
    received = data;
    return { id: 'new', ...data };
  });
  try {
    const r = await call('POST', '/', { name: 'Spa 1', outputPath: 'pci-0000:00:1f.3', outputDev: 0, confirmedTone: true });
    assert.equal(r.status, 200);
    assert.deepEqual(
      { host: received.host, port: received.port, outputPath: received.outputPath, outputDev: received.outputDev, confirmedTone: received.confirmedTone },
      { host: '127.0.0.1', port: 1704, outputPath: 'pci-0000:00:1f.3', outputDev: 0, confirmedTone: true },
    );
  } finally {
    restore();
  }
  restore = stub('createInstance', async () => {
    throw new OutputSelectionError('Play the test tone on the new output and confirm you heard it before saving.');
  });
  try {
    const r = await call('POST', '/', { name: 'Spa 1', outputPath: 'pci-0000:00:1f.3', outputDev: 0 });
    assert.equal(r.status, 400);
    assert.match(r.body.error, /test tone/);
  } finally {
    restore();
  }
});

test('POST / still accepts a legacy soundcard and rejects a body with no output', async () => {
  const restore = stub('createInstance', async (data: any) => ({ id: 'new', ...data }));
  try {
    assert.equal((await call('POST', '/', { name: 'Old', soundcard: 'hw:CARD=A,DEV=0' })).status, 200);
    assert.equal((await call('POST', '/', { name: 'Nothing' })).status, 400);
    assert.equal((await call('POST', '/', { name: 'Half', outputPath: 'pci-0000:00:1f.3' })).status, 400);
  } finally {
    restore();
  }
});

test('PUT /:id maps OutputSelectionError to 400', async () => {
  const restore = stub('updateInstance', async () => {
    throw new OutputSelectionError('Output USB 1.2 is already used by Spa 2.');
  });
  try {
    const r = await call('PUT', '/abc', { outputPath: 'x', outputDev: 0, confirmedTone: true });
    assert.equal(r.status, 400);
    assert.match(r.body.error, /already used/);
  } finally {
    restore();
  }
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `cd server && LOG_LEVEL=silent node --test --require ts-node/register src/routes/snapclientInstances.test.ts`
Expected: FAIL (`/outputs` → 404/400, tone routes missing, create rejects `outputPath` bodies).

- [ ] **Step 3: Update the schemas**

In `server/src/schemas/snapclientInstances.ts`, add `TestOutputToneInput` to the shared type import and replace `createSnapclientInstanceBodySchema` with:

```ts
// ---- POST /api/snapclient-instances ----
//
// An output is either a physical port (outputPath + outputDev; the UI's
// only option, see docs/superpowers/specs/2026-12-02-physical-output-paths-design.md)
// or a legacy ALSA name (`soundcard`), still accepted for API clients.
// Port validation, the tone confirmation and "in use" checks happen in
// the service (OutputSelectionError -> 400). host/port defaults are
// unchanged: an explicit falsy port, e.g. 0, also falls back.
export const createSnapclientInstanceBodySchema = z
  .object({
    name: z.string().min(1, 'name and an output are required'),
    host: z.string().optional(),
    port: z.number().optional(),
    soundcard: z.string().min(1).optional(),
    outputPath: z.string().min(1).optional(),
    outputDev: z.number().int().min(0).optional(),
    confirmedTone: z.boolean().optional(),
    hostId: z.string().optional(),
  })
  .refine(raw => (raw.outputPath !== undefined ? raw.outputDev !== undefined : raw.soundcard !== undefined), {
    message: 'name and an output are required',
  })
  .transform(
    (raw): CreateSnapclientInstanceInput => ({
      name: raw.name,
      host: raw.host || '127.0.0.1',
      port: raw.port || 1704,
      soundcard: raw.soundcard,
      outputPath: raw.outputPath,
      outputDev: raw.outputDev,
      confirmedTone: raw.confirmedTone,
      hostId: raw.hostId,
    })
  );

// ---- POST /api/snapclient-instances/outputs/tone ----
export const testOutputToneBodySchema: z.ZodSchema<TestOutputToneInput> = z.object({
  outputPath: z.string().min(1),
  outputDev: z.number().int().min(0),
});
```

- [ ] **Step 4: Update the routes**

In `server/src/routes/snapclientInstances.ts`:

Change the service import to:

```ts
import { snapclientInstanceService, OutputSelectionError, ToneError } from '../services/snapclientInstances';
```

Add `testOutputToneBodySchema` to the schema import and `TestOutputToneInput` to the shared type import.

Add this helper after `router.use(authenticateToken);`:

```ts
function sendError(res: Response, err: any) {
  if (err instanceof OutputSelectionError) return res.status(400).json({ error: err.message });
  if (err instanceof ToneError) return res.status(409).json({ error: err.message, pcm: err.pcm });
  return res.status(500).json({ error: err.message });
}
```

Add these routes right after the `GET /devices` route (they must come before `POST /:id/:action`, which would otherwise answer `/outputs/tone` and `/:id/tone` with "Invalid action"):

```ts
// Physical ports under /dev/snd/by-path, with the instance using each one.
router.get('/outputs', async (_req: Request, res: Response) => {
  try {
    res.json({ outputs: await snapclientInstanceService.listOutputs() });
  } catch (err: any) {
    sendError(res, err);
  }
});

// Test tone on a port before saving it.
router.post('/outputs/tone', validate({ body: testOutputToneBodySchema }), async (req: Request, res: Response) => {
  try {
    const { outputPath, outputDev } = (req as ValidatedRequest<TestOutputToneInput>).validated.body;
    res.json(await snapclientInstanceService.testOutputTone(outputPath, outputDev));
  } catch (err: any) {
    sendError(res, err);
  }
});

// Test tone on an instance's own output.
router.post('/:id/tone', async (req: Request, res: Response) => {
  try {
    const result = await snapclientInstanceService.testInstanceTone(req.params.id);
    if (!result) return res.status(404).json({ error: 'Instance not found' });
    res.json(result);
  } catch (err: any) {
    sendError(res, err);
  }
});
```

In the `POST /` and `PUT /:id` handlers, replace `res.status(500).json({ error: err.message });` with `sendError(res, err);`.

- [ ] **Step 5: Run the tests to verify they pass**

Run: `cd server && LOG_LEVEL=silent node --test --require ts-node/register src/routes/snapclientInstances.test.ts && npm run build`
Expected: all PASS; build has no errors.

- [ ] **Step 6: Commit**

```bash
git add server/src/schemas/snapclientInstances.ts server/src/routes/snapclientInstances.ts server/src/routes/snapclientInstances.test.ts
git commit -m "feat(api): add physical output and test tone endpoints for snapclient instances" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 6: Client — output picker, instance summary, dashboard

**Files:**
- Modify: `client/src/stores/snapclientInstances.ts`
- Create: `client/src/components/snapclient/OutputPicker.vue`
- Create: `client/src/components/snapclient/InstanceOutputSummary.vue`
- Create: `client/src/components/snapclient/__tests__/OutputPicker.test.ts`
- Create: `client/src/components/snapclient/__tests__/InstanceOutputSummary.test.ts`
- Modify: `client/src/views/ClientDashboard.vue`
- Modify: `client/src/locales/en/clientDashboard.json`, `client/src/locales/es/clientDashboard.json`

**Interfaces:**
- Consumes: HTTP API from Task 5; shared `PhysicalOutput`, `SnapclientInstance`, `LastStart`, `ToneResult`, `TestOutputToneInput`.
- Produces:
  - Store: `outputs: Ref<PhysicalOutput[]>`, `fetchOutputs(): Promise<void>`, `testInstanceTone(id: string): Promise<ToneResult>`, `testOutputTone(input: TestOutputToneInput): Promise<ToneResult>`.
  - `OutputPicker` props `{ outputs: PhysicalOutput[]; instanceId: string | null; zoneName: string; modelValue: { outputPath: string; outputDev: number } | null; confirmed: boolean }`, emits `update:modelValue`, `update:confirmed`.
  - `InstanceOutputSummary` props `{ instance: SnapclientInstance }`, emits `tone`.

- [ ] **Step 1: Add the strings**

Add to `client/src/locales/en/clientDashboard.json` (inside the top-level object):

```json
  "outputPort": "Physical port",
  "byNameBadge": "By name (may change after a reboot)",
  "switchToPhysical": "Switch to physical port",
  "currentPcm": "{pcm} now",
  "inUseBy": "In use by {name}",
  "testTone": "Test tone",
  "tonePlaying": "Playing…",
  "tonePlayed": "Played on {pcm}",
  "toneFailed": "Tone failed: {error}",
  "confirmHeard": "I heard the tone in {zone}",
  "confirmHeardHint": "Play the test tone first.",
  "thisZone": "this zone",
  "lastStart": "Last start",
  "lastStartPcm": "{pcm} · {time}",
  "lastStartMissing": "Missing DAC on {port} (waiting)",
  "lastStartNotPlayback": "PCM {dev} on {port} is not a playback device",
  "lastStartInvalid": "{port} is not a valid sound device",
  "lastStartLost": "DAC on {port} disappeared; restarting",
  "lastStartNever": "Not started on this port yet",
  "noPhysicalOutputs": "No sound outputs found under /dev/snd/by-path."
```

Add to `client/src/locales/es/clientDashboard.json`:

```json
  "outputPort": "Puerto físico",
  "byNameBadge": "Por nombre (puede cambiar al reiniciar)",
  "switchToPhysical": "Cambiar a puerto físico",
  "currentPcm": "{pcm} ahora",
  "inUseBy": "En uso por {name}",
  "testTone": "Probar tono",
  "tonePlaying": "Reproduciendo…",
  "tonePlayed": "Sonó en {pcm}",
  "toneFailed": "El tono falló: {error}",
  "confirmHeard": "Escuché el tono en {zone}",
  "confirmHeardHint": "Primero reproduce el tono.",
  "thisZone": "esta zona",
  "lastStart": "Último arranque",
  "lastStartPcm": "{pcm} · {time}",
  "lastStartMissing": "Falta DAC en {port} (esperando)",
  "lastStartNotPlayback": "El PCM {dev} en {port} no es de reproducción",
  "lastStartInvalid": "{port} no es un dispositivo de sonido válido",
  "lastStartLost": "El DAC en {port} desapareció; reiniciando",
  "lastStartNever": "Aún no arrancó en este puerto",
  "noPhysicalOutputs": "No se encontraron salidas de sonido en /dev/snd/by-path."
```

- [ ] **Step 2: Extend the store**

In `client/src/stores/snapclientInstances.ts`, add `PhysicalOutput`, `TestOutputToneInput`, `ToneResult` to the shared type import, re-export `PhysicalOutput` (`export type { AlsaControl, AudioDevice, PhysicalOutput, SnapclientInstance };`), and add inside the store:

```ts
  const outputs = ref<PhysicalOutput[]>([]);

  async function fetchOutputs() {
    try {
      const data = await fetchApi<{ outputs: PhysicalOutput[] }>('/snapclient-instances/outputs');
      outputs.value = data.outputs;
    } catch (err) {
      console.error('Failed to fetch physical outputs:', err);
    }
  }

  /** Throws with the server's message (busy device, missing port). */
  async function testInstanceTone(id: string): Promise<ToneResult> {
    return fetchApi<ToneResult>(`/snapclient-instances/${id}/tone`, { method: 'POST' });
  }

  async function testOutputTone(input: TestOutputToneInput): Promise<ToneResult> {
    return fetchApi<ToneResult>('/snapclient-instances/outputs/tone', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }
```

and add `outputs, fetchOutputs, testInstanceTone, testOutputTone` to the returned object.

- [ ] **Step 3: Write the failing component tests**

`client/src/components/snapclient/__tests__/OutputPicker.test.ts`:

```ts
import { describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import OutputPicker from '../OutputPicker.vue';
import { createTestI18n } from '../../../test/mountView';
import { useSnapclientInstancesStore, type PhysicalOutput } from '../../../stores/snapclientInstances';

const outputs: PhysicalOutput[] = [
  { path: 'pci-0000:00:14.0-usb-0:1.2:1.0', port: 'USB 1.2', cardNumber: 1, cardId: 'A', cardName: 'USB-C to 3.5mm Headphone Jack Adapter', device: 0, deviceName: 'USB Audio', pcm: 'hw:1,0', inUseBy: null },
  { path: 'pci-0000:00:14.0-usb-0:1.3:1.0', port: 'USB 1.3', cardNumber: 2, cardId: 'A_1', cardName: 'USB-C to 3.5mm Headphone Jack Adapter', device: 0, deviceName: 'USB Audio', pcm: 'hw:2,0', inUseBy: { id: 'other', name: 'Spa 2' } },
];

function mountPicker(props: Partial<InstanceType<typeof OutputPicker>['$props']> = {}) {
  const pinia = createPinia();
  setActivePinia(pinia);
  return mount(OutputPicker, {
    props: { outputs, instanceId: null, zoneName: 'Spa 1', modelValue: null, confirmed: false, ...props },
    global: { plugins: [pinia, createTestI18n()] },
  });
}

describe('OutputPicker', () => {
  it('shows card, port, path and current PCM; disables ports used by other instances', () => {
    const w = mountPicker();
    const text = w.text();
    expect(text).toContain('USB-C to 3.5mm Headphone Jack Adapter');
    expect(text).toContain('USB 1.2');
    expect(text).toContain('pci-0000:00:14.0-usb-0:1.2:1.0');
    expect(text).toContain('hw:1,0 now');
    expect(text).toContain('In use by Spa 2');
    const radios = w.findAll('input[type="radio"]');
    expect((radios[1].element as HTMLInputElement).disabled).toBe(true);
  });

  it('lets an instance keep its own port', () => {
    const w = mountPicker({ instanceId: 'other' });
    const radios = w.findAll('input[type="radio"]');
    expect((radios[1].element as HTMLInputElement).disabled).toBe(false);
  });

  it('selecting a port emits it and clears the confirmation', async () => {
    const w = mountPicker({ confirmed: true });
    await w.findAll('input[type="radio"]')[0].setValue(true);
    expect(w.emitted('update:modelValue')![0]).toEqual([{ outputPath: outputs[0].path, outputDev: 0 }]);
    expect(w.emitted('update:confirmed')![0]).toEqual([false]);
  });

  it('confirmation stays disabled until the tone played on the selected port', async () => {
    const w = mountPicker({ modelValue: { outputPath: outputs[0].path, outputDev: 0 } });
    const store = useSnapclientInstancesStore();
    store.testOutputTone = vi.fn().mockResolvedValue({ pcm: 'hw:1,0' });
    const checkbox = () => w.find('input[type="checkbox"]').element as HTMLInputElement;
    expect(checkbox().disabled).toBe(true);

    await w.find('[data-test="test-tone"]').trigger('click');
    await flushPromises();
    expect(store.testOutputTone).toHaveBeenCalledWith({ outputPath: outputs[0].path, outputDev: 0 });
    expect(w.text()).toContain('Played on hw:1,0');
    expect(checkbox().disabled).toBe(false);
    await w.find('input[type="checkbox"]').setValue(true);
    expect(w.emitted('update:confirmed')!.at(-1)).toEqual([true]);
    expect(w.text()).toContain('I heard the tone in Spa 1');
  });

  it('shows the tone error and keeps the confirmation disabled', async () => {
    const w = mountPicker({ modelValue: { outputPath: outputs[0].path, outputDev: 0 } });
    const store = useSnapclientInstancesStore();
    store.testOutputTone = vi.fn().mockRejectedValue(new Error('Device or resource busy. Stop the instance that uses this output to test it.'));
    await w.find('[data-test="test-tone"]').trigger('click');
    await flushPromises();
    expect(w.text()).toContain('Tone failed: Device or resource busy');
    expect((w.find('input[type="checkbox"]').element as HTMLInputElement).disabled).toBe(true);
  });
});
```

`client/src/components/snapclient/__tests__/InstanceOutputSummary.test.ts`:

```ts
import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import InstanceOutputSummary from '../InstanceOutputSummary.vue';
import { createTestI18n } from '../../../test/mountView';
import type { SnapclientInstance } from '../../../stores/snapclientInstances';

const base: SnapclientInstance = {
  id: 'i1', name: 'Spa 1', host: '127.0.0.1', port: 1704, soundcard: 'hw:1,0', hostId: null, instanceNum: 1,
  enabled: true, status: 'active', outputPath: 'pci-0000:00:14.0-usb-0:1.2:1.0', outputDev: 0, outputPort: 'USB 1.2',
  lastStart: null, mixerCard: '1',
};

function render(instance: Partial<SnapclientInstance>) {
  return mount(InstanceOutputSummary, { props: { instance: { ...base, ...instance } }, global: { plugins: [createTestI18n()] } });
}

describe('InstanceOutputSummary', () => {
  it('legacy instance: shows the name and the by-name badge', () => {
    const w = render({ outputPath: null, outputDev: null, outputPort: null, soundcard: 'hw:CARD=A_1,DEV=0' });
    expect(w.text()).toContain('hw:CARD=A_1,DEV=0');
    expect(w.text()).toContain('By name (may change after a reboot)');
  });

  it('physical instance: shows the port and path', () => {
    const w = render({});
    expect(w.text()).toContain('USB 1.2');
    expect(w.text()).toContain('pci-0000:00:14.0-usb-0:1.2:1.0');
    expect(w.text()).toContain('Not started on this port yet');
  });

  it('shows the PCM of the last start', () => {
    const w = render({ lastStart: { status: 'running', path: base.outputPath!, port: 'USB 1.2', dev: 0, pcm: 'hw:2,0', at: '2026-12-02T14:32:00Z' } });
    expect(w.text()).toContain('hw:2,0 ·');
  });

  it('shows which port is missing', () => {
    const w = render({ lastStart: { status: 'missing', path: base.outputPath!, port: 'USB 1.2', dev: 0, pcm: null, at: '2026-12-02T14:32:00Z' } });
    expect(w.text()).toContain('Missing DAC on USB 1.2 (waiting)');
  });

  it('emits tone when the button is clicked', async () => {
    const w = render({});
    await w.find('[data-test="instance-tone"]').trigger('click');
    expect(w.emitted('tone')).toHaveLength(1);
  });
});
```

- [ ] **Step 4: Run the tests to verify they fail**

Run: `cd client && npx vitest run src/components/snapclient`
Expected: FAIL (components do not exist).

- [ ] **Step 5: Write `OutputPicker.vue`**

`client/src/components/snapclient/OutputPicker.vue`:

```vue
<script setup lang="ts">
// Choose a physical port for a snapclient instance. Saving a new port
// requires playing the test tone on it and ticking "I heard the tone", so
// a zone is never bound to a DAC the user has not identified by ear.
import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useSnapclientInstancesStore, type PhysicalOutput } from '../../stores/snapclientInstances';

type Selection = { outputPath: string; outputDev: number };

const props = defineProps<{
  outputs: PhysicalOutput[];
  instanceId: string | null;
  zoneName: string;
  modelValue: Selection | null;
  confirmed: boolean;
}>();
const emit = defineEmits<{ 'update:modelValue': [Selection]; 'update:confirmed': [boolean] }>();

const { t } = useI18n({ useScope: 'global' });
const store = useSnapclientInstancesStore();

const tone = ref<{ state: 'idle' | 'playing' | 'played' | 'failed'; message: string }>({ state: 'idle', message: '' });

const key = (o: { path: string; device: number }) => `${o.path}#${o.device}`;
const selectedKey = computed(() => (props.modelValue ? `${props.modelValue.outputPath}#${props.modelValue.outputDev}` : ''));

watch(selectedKey, () => {
  tone.value = { state: 'idle', message: '' };
});

function usedByOther(o: PhysicalOutput): boolean {
  return !!o.inUseBy && o.inUseBy.id !== props.instanceId;
}

function select(o: PhysicalOutput) {
  emit('update:modelValue', { outputPath: o.path, outputDev: o.device });
  emit('update:confirmed', false);
}

async function playTone() {
  if (!props.modelValue) return;
  tone.value = { state: 'playing', message: '' };
  try {
    const { pcm } = await store.testOutputTone(props.modelValue);
    tone.value = { state: 'played', message: t('clientDashboard.tonePlayed', { pcm }) };
  } catch (err: any) {
    tone.value = { state: 'failed', message: t('clientDashboard.toneFailed', { error: err.message }) };
  }
}
</script>

<template>
  <div class="space-y-3">
    <div v-if="outputs.length === 0" class="p-3 rounded-xl bg-inset border border-line text-xs text-text-muted italic">
      {{ t('clientDashboard.noPhysicalOutputs') }}
    </div>
    <div v-else class="space-y-2 max-h-56 overflow-y-auto pr-1">
      <label
        v-for="o in outputs"
        :key="key(o)"
        :class="[
          'flex items-start gap-3 p-3 rounded-xl border transition-all',
          usedByOther(o)
            ? 'border-line bg-inset opacity-40 cursor-not-allowed'
            : selectedKey === key(o)
              ? 'border-brand-primary/50 bg-brand-primary/10 cursor-pointer'
              : 'border-line bg-inset hover:border-brand-primary/30 hover:bg-line cursor-pointer',
        ]"
      >
        <input
          type="radio"
          name="physical-output"
          :checked="selectedKey === key(o)"
          :disabled="usedByOther(o)"
          class="mt-0.5 accent-brand-primary"
          @change="select(o)"
        />
        <div class="flex-1 min-w-0">
          <p class="text-xs font-bold text-text-main truncate">{{ o.cardName }}</p>
          <p class="text-[11px] text-text-main">{{ o.port }} · {{ o.deviceName }}</p>
          <p class="text-[10px] font-mono text-text-muted break-all">{{ o.path }}</p>
          <p class="text-[10px] font-mono text-brand-primary mt-0.5">{{ t('clientDashboard.currentPcm', { pcm: o.pcm }) }}</p>
          <span
            v-if="usedByOther(o)"
            class="inline-block mt-1 px-1.5 py-0.5 bg-danger/10 border border-danger/20 text-danger text-[10px] font-semibold rounded"
          >{{ t('clientDashboard.inUseBy', { name: o.inUseBy!.name }) }}</span>
        </div>
      </label>
    </div>

    <div v-if="modelValue" class="p-3 rounded-xl bg-inset border border-line space-y-2">
      <div class="flex items-center gap-3">
        <button
          type="button"
          data-test="test-tone"
          class="px-3 py-1.5 rounded-lg border border-line bg-brand-surface text-xs font-semibold text-text-main hover:bg-line disabled:opacity-50"
          :disabled="tone.state === 'playing'"
          @click="playTone"
        >
          <span class="material-symbols-outlined text-[0.95rem] align-middle" aria-hidden="true">graphic_eq</span>
          {{ tone.state === 'playing' ? t('clientDashboard.tonePlaying') : t('clientDashboard.testTone') }}
        </button>
        <span
          v-if="tone.message"
          :class="tone.state === 'failed' ? 'text-danger' : 'text-success'"
          class="text-[11px]"
          role="status"
        >{{ tone.message }}</span>
      </div>
      <label class="flex items-center gap-2 text-xs text-text-main" :class="tone.state !== 'played' ? 'opacity-60' : ''">
        <input
          type="checkbox"
          :checked="confirmed"
          :disabled="tone.state !== 'played'"
          class="accent-brand-primary"
          @change="emit('update:confirmed', ($event.target as HTMLInputElement).checked)"
        />
        {{ t('clientDashboard.confirmHeard', { zone: zoneName || t('clientDashboard.thisZone') }) }}
      </label>
      <p v-if="tone.state !== 'played'" class="text-[10px] text-text-muted">{{ t('clientDashboard.confirmHeardHint') }}</p>
    </div>
  </div>
</template>
```

- [ ] **Step 6: Write `InstanceOutputSummary.vue`**

`client/src/components/snapclient/InstanceOutputSummary.vue`:

```vue
<script setup lang="ts">
// The saved output of an instance and what its last start actually used.
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import type { SnapclientInstance } from '../../stores/snapclientInstances';

const props = defineProps<{ instance: SnapclientInstance }>();
const emit = defineEmits<{ tone: [] }>();
const { t } = useI18n({ useScope: 'global' });

const lastStartText = computed(() => {
  const s = props.instance.lastStart;
  if (!props.instance.outputPath) return null;
  if (!s) return t('clientDashboard.lastStartNever');
  const time = s.at ? new Date(s.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
  switch (s.status) {
    case 'running':
    case 'exited':
      return t('clientDashboard.lastStartPcm', { pcm: s.pcm ?? '?', time });
    case 'missing':
      return t('clientDashboard.lastStartMissing', { port: s.port });
    case 'not-playback':
      return t('clientDashboard.lastStartNotPlayback', { dev: s.dev ?? '?', port: s.port });
    case 'lost':
      return t('clientDashboard.lastStartLost', { port: s.port });
    default:
      return t('clientDashboard.lastStartInvalid', { port: s.port });
  }
});

const lastStartProblem = computed(() => {
  const status = props.instance.lastStart?.status;
  return !!status && status !== 'running' && status !== 'exited';
});
</script>

<template>
  <div class="p-2.5 rounded-xl bg-inset border border-line space-y-1.5">
    <div class="flex items-center justify-between gap-2">
      <span class="text-[10px] font-bold text-text-muted uppercase tracking-wider">{{ t('clientDashboard.audioOutput') }}</span>
      <button
        type="button"
        data-test="instance-tone"
        class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md border border-line text-[10px] font-semibold text-text-main hover:bg-line"
        @click="emit('tone')"
      >
        <span class="material-symbols-outlined text-[0.85rem]" aria-hidden="true">graphic_eq</span>
        {{ t('clientDashboard.testTone') }}
      </button>
    </div>

    <template v-if="instance.outputPath">
      <p class="text-xs font-semibold text-text-main">{{ t('clientDashboard.outputPort') }}: {{ instance.outputPort }}</p>
      <p class="text-[10px] font-mono text-text-muted break-all">{{ instance.outputPath }} · PCM {{ instance.outputDev }}</p>
      <p class="text-[11px]" :class="lastStartProblem ? 'text-danger' : 'text-text-muted'">
        <span class="font-semibold">{{ t('clientDashboard.lastStart') }}:</span>
        <span class="font-mono"> {{ lastStartText }}</span>
      </p>
    </template>
    <template v-else>
      <span class="text-[11px] font-mono text-brand-primary break-all">{{ instance.soundcard }}</span>
      <span class="block w-fit px-1.5 py-0.5 rounded bg-warning/10 border border-warning/20 text-warning text-[10px] font-semibold">
        {{ t('clientDashboard.byNameBadge') }}
      </span>
    </template>
  </div>
</template>
```

The `text-warning bg-warning/10 border-warning/20` classes are the ones `client/src/components/ui/Badge.vue` uses for its `warning` variant.

- [ ] **Step 7: Run the component tests**

Run: `cd client && npx vitest run src/components/snapclient`
Expected: all PASS.

- [ ] **Step 8: Wire the dashboard**

In `client/src/views/ClientDashboard.vue`:

8a. Imports — add:

```ts
import OutputPicker from '../components/snapclient/OutputPicker.vue';
import InstanceOutputSummary from '../components/snapclient/InstanceOutputSummary.vue';
```

8b. Replace the modal state block (from `const form = ref(...)` through `submitForm`) with:

```ts
type OutputSelection = { outputPath: string; outputDev: number };
const form = ref({ name: '', host: '127.0.0.1', port: 1704, hostId: '' });
const output = ref<OutputSelection | null>(null);
const outputConfirmed = ref(false);
// A legacy (name-based) instance keeps its output unless the user opts in.
const switchingToPhysical = ref(false);

const isLegacyEdit = computed(() => !!editingInstance.value && !editingInstance.value.outputPath);
const showPicker = computed(() => !isLegacyEdit.value || switchingToPhysical.value);

const outputChanged = computed(() => {
  const inst = editingInstance.value;
  if (!output.value) return false;
  return !inst || inst.outputPath !== output.value.outputPath || inst.outputDev !== output.value.outputDev;
});

const canSave = computed(() => {
  if (!form.value.name || instanceStore.loading) return false;
  if (isLegacyEdit.value && !switchingToPhysical.value) return true;
  if (!output.value) return false;
  return !outputChanged.value || outputConfirmed.value;
});

async function openCreate() {
  editingInstance.value = null;
  form.value = { name: '', host: '127.0.0.1', port: 1704, hostId: '' };
  output.value = null;
  outputConfirmed.value = false;
  switchingToPhysical.value = false;
  showModal.value = true;
  await instanceStore.fetchOutputs();
}

async function openEdit(inst: SnapclientInstance) {
  editingInstance.value = inst;
  form.value = { name: inst.name, host: inst.host, port: inst.port, hostId: inst.hostId || '' };
  output.value = inst.outputPath !== null && inst.outputDev !== null ? { outputPath: inst.outputPath, outputDev: inst.outputDev } : null;
  outputConfirmed.value = false;
  switchingToPhysical.value = false;
  showModal.value = true;
  await instanceStore.fetchOutputs();
}

function closeModal() {
  showModal.value = false;
  editingInstance.value = null;
}

async function submitForm() {
  if (!canSave.value) {
    uiStore.showToast(t('clientDashboard.nameAndDeviceRequired'), 'error');
    return;
  }
  const base = {
    name: form.value.name,
    host: form.value.host,
    port: form.value.port,
    hostId: form.value.hostId || undefined,
  };
  const outputFields =
    output.value && outputChanged.value
      ? { outputPath: output.value.outputPath, outputDev: output.value.outputDev, confirmedTone: outputConfirmed.value }
      : {};
  try {
    if (editingInstance.value) {
      await instanceStore.updateInstance(editingInstance.value.id, { ...base, ...outputFields });
      uiStore.showToast(t('clientDashboard.instanceUpdated'), 'success');
    } else {
      await instanceStore.createInstance({ ...base, ...outputFields });
      uiStore.showToast(t('clientDashboard.instanceCreated'), 'success');
    }
    closeModal();
    await Promise.all([instanceStore.fetchInstances(), instanceStore.fetchOutputs()]);
  } catch (err: any) {
    uiStore.showToast(t('clientDashboard.errorToast') + err.message, 'error');
  }
}

async function handleInstanceTone(inst: SnapclientInstance) {
  try {
    const { pcm } = await instanceStore.testInstanceTone(inst.id);
    uiStore.showToast(t('clientDashboard.tonePlayed', { pcm }), 'success');
  } catch (err: any) {
    uiStore.showToast(t('clientDashboard.toneFailed', { error: err.message }), 'error');
  }
}
```

Also delete the now-unused `availableDevices` computed. In `handleDelete`, replace `await instanceStore.fetchDevices();` with `await instanceStore.fetchOutputs();`. In `onMounted`, replace `instanceStore.fetchDevices()` with `instanceStore.fetchOutputs()`.

8c. ALSA mixer — delete `cardIdFromHwId()`. In `toggleAlsa`, replace `const cardId = cardIdFromHwId(inst.soundcard);` and the fetch with:

```ts
  if (state.expanded && state.controls.length === 0 && inst.mixerCard) {
    state.controls = await instanceStore.fetchAlsaControls(inst.mixerCard).catch(() => []);
  }
```

(remove the old `if (state.expanded && state.controls.length === 0) {` block). In `handleAlsaChange`, replace `const cardId = cardIdFromHwId(inst.soundcard);` with `const cardId = inst.mixerCard; if (!cardId) return;` and keep the rest.

8d. Instance card template — replace the `<!-- Soundcard -->` block:

```html
                <!-- Soundcard -->
                <div class="p-2.5 rounded-xl bg-inset border border-line">
                  <span class="text-[10px] font-bold text-text-muted uppercase tracking-wider block mb-1">{{ t('clientDashboard.audioOutput') }}</span>
                  <span class="text-[11px] font-mono text-brand-primary break-all">{{ inst.soundcard }}</span>
                </div>
```

with:

```html
                <InstanceOutputSummary :instance="inst" @tone="handleInstanceTone(inst)" />
```

and wrap the ALSA mixer block's outer `<div class="rounded-xl border border-line overflow-hidden">` with `v-if="inst.mixerCard"`.

8e. Modal template — replace the whole `<!-- Audio Device -->` `<div>...</div>` block with:

```html
              <!-- Audio output -->
              <div>
                <label class="text-[10px] font-semibold text-text-muted uppercase tracking-wider block mb-1.5">{{ t('clientDashboard.audioOutputDevice') }}</label>
                <div v-if="isLegacyEdit && !switchingToPhysical" class="p-3 rounded-xl bg-inset border border-line space-y-2">
                  <p class="text-[11px] font-mono text-brand-primary break-all">{{ editingInstance?.soundcard }}</p>
                  <span class="block w-fit px-1.5 py-0.5 rounded bg-warning/10 border border-warning/20 text-warning text-[10px] font-semibold">{{ t('clientDashboard.byNameBadge') }}</span>
                  <button type="button" data-test="switch-to-physical" class="px-3 py-1.5 rounded-lg border border-line bg-brand-surface text-xs font-semibold text-text-main hover:bg-line" @click="switchingToPhysical = true">
                    {{ t('clientDashboard.switchToPhysical') }}
                  </button>
                </div>
                <OutputPicker
                  v-if="showPicker"
                  v-model="output"
                  v-model:confirmed="outputConfirmed"
                  :outputs="instanceStore.outputs"
                  :instance-id="editingInstance?.id ?? null"
                  :zone-name="form.name"
                />
              </div>
```

8f. Save button — replace `:disabled="!form.name || !form.soundcard || instanceStore.loading"` with `:disabled="!canSave"`.

- [ ] **Step 9: Typecheck and run the client suite**

Run: `cd client && npx vue-tsc -b && npx vitest run`
Expected: no type errors; all tests PASS. If `ClientDashboard.smoke.test.ts` sets instances without the new fields, add `outputPath: null, outputDev: null, outputPort: null, lastStart: null, mixerCard: null` to its fixture objects.

Run theme check from the repo root: `./client/scripts/check-theme-tokens.sh` — Expected: passes.

- [ ] **Step 10: Commit**

```bash
git add client/src
git commit -m "feat(client): choose physical ports and test them by ear before saving" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 7: Release packaging and documentation

**Files:**
- Modify: `.github/workflows/release.yml`
- Create: `docs/snapclient-outputs.md`
- Modify: `docs/api.md` (snapclient instances section, ~line 885)
- Modify: `docs/superpowers/specs/2026-12-02-physical-output-paths-design.md` (one amendment)

**Interfaces:**
- Consumes: everything above. Produces documentation only, plus the launcher in the release zip.

- [ ] **Step 1: Ship the launcher in the release**

In `.github/workflows/release.yml`, in the "Prepare Release Package" step, right after:

```yaml
          cp ../server/scripts/install-shairport-sync.sh server/scripts/install-shairport-sync.sh
          chmod +x server/scripts/install-shairport-sync.sh
```

add:

```yaml
          # Physical-port snapclient units run this as ExecStart
          # (services/snapclientOutputs.ts's LAUNCHER_PATH resolves to
          # server/scripts/ next to server/dist/). Without it those units
          # would fail to start after an update.
          cp ../server/scripts/snapclient-launch.sh server/scripts/snapclient-launch.sh
          chmod +x server/scripts/snapclient-launch.sh
```

`scripts/install.sh` copies the whole release tree (`cp -r "$RELEASE_ROOT/." "$STAGE_DIR/"`, which keeps the execute bit), so it needs no change.

- [ ] **Step 2: Write `docs/snapclient-outputs.md`**

```markdown
# Snapclient outputs

Each snapclient instance plays through one ALSA output. Snapcast Manager
can bind an instance to a **physical port** so it keeps its DAC after a
reboot, even with several identical USB DACs.

## Why names are not enough

Linux names sound cards in the order it detects them. Identical USB DACs
get `A`, `A_1`, `A_2`, … and card numbers `1`, `2`, `3`, … in that order,
which can change between boots. An instance saved as `hw:CARD=A_1,DEV=0`
can end up on a different DAC without any error.

A port under `/dev/snd/by-path/` (for example
`pci-0000:00:14.0-usb-0:1.2:1.0`) names the physical USB port, so it does
not change.

## How it works

- The output list shows, for each port: the card name, a short port label
  (`USB 1.2`, `PCI 00:1f.3`), the full path, and the PCM it maps to right
  now (`hw:2,0 now`). HDMI and S/PDIF outputs are not listed.
- A port can only be saved after you play the **test tone** on it and tick
  "I heard the tone in <zone>".
- On every start of the instance (boot, manual start, automatic restart),
  `server/scripts/snapclient-launch.sh` resolves the port to `hw:N,D`,
  checks it is a playback device and starts snapclient with `-s hw:N,D`.
- If the DAC is missing, the instance does **not** start on any other
  output. It waits 30 s, then systemd retries every 5 s, so it starts by
  itself once the DAC appears.
- If the DAC disappears while playing, snapclient is stopped and the port
  is resolved again on the next start. This stops it from playing on
  another DAC that took the same card number.
- The instance card shows the saved port and its **last start**: the PCM
  used (`hw:2,0 · 14:32`), or why it is not playing ("Missing DAC on USB
  1.2 (waiting)").

## Existing instances

Instances created before this feature keep working exactly as before, by
name, and show the badge "By name (may change after a reboot)". They are
not switched automatically, because the name may already point at a
different DAC than the one you set up.

To switch one: **Edit** → **Switch to physical port** → choose the port →
**Test tone** → tick the confirmation → **Save changes**. The instance
keeps its host ID and instance number, so Snapserver still sees the same
client (same group, same volume).

## Test tone

**Test tone** plays a 1 s, 700 Hz tone at a low level on the exact output
the instance would use. While the instance is playing, its DAC is busy and
the tone fails with "Device or resource busy"; stop the instance first.

## Validating a multi-zone host (example: Dell Wyse 5070, 8 zones)

Seven identical USB DACs and the built-in jack, Snapcast Manager and
snapclient on the host.

### 1. Each zone alone

For each zone, one at a time:

1. Stop all instances.
2. Edit the zone, choose its port, **Test tone**, confirm you heard it in
   the right room, save.
3. Start only this instance and play real audio to its Snapserver group.
4. Check the card shows `Last start: hw:N,D` and you hear it only in that
   room.
5. Note the port label (`USB 1.2`, …) next to the zone name. Label the
   cables or ports.

### 2. All zones together

1. Start all eight instances.
2. Play different audio (or the same stream with different volumes) to
   each group and walk the rooms.
3. On the host, check that every instance has a different PCM:

   ```bash
   cat /run/snapclient-manager/*/state | grep pcm=
   ```

### 3. After a reboot

1. Reboot the host.
2. Wait for all instances to show **Running**. A DAC that appears late
   shows "Missing DAC … (waiting)" for a few seconds, then starts.
3. Repeat the room walk from step 2. The PCM numbers may differ from
   before the reboot; the rooms must not.

### 4. Different plug order

1. Shut the host down, unplug all USB DACs.
2. Plug them back **into the same ports but in a different order**, boot.
3. Repeat the room walk. Each zone must still play in its own room.

### 5. A missing DAC

1. Unplug one DAC while everything plays.
2. Its zone stops within a few seconds and shows "Missing DAC on <port>
   (waiting)"; the other seven keep playing.
3. Plug it back into the same port. Its zone starts again by itself.

Useful commands on the host:

```bash
ls -l /dev/snd/by-path/
cat /proc/asound/cards
journalctl -u 'snapclient-manager-*' -n 50 --no-pager
```
```

- [ ] **Step 3: Update `docs/api.md`**

In the "Snapclient instances" section, add entries following the file's existing format for:

- `GET /api/snapclient-instances/outputs` — AUTH. Response `{ outputs: PhysicalOutput[] }`; fields `path, port, cardNumber, cardId, cardName, device, deviceName, pcm, inUseBy`.
- `POST /api/snapclient-instances/outputs/tone` — AUTH — **Zod** (`testOutputToneBodySchema`). Body `{ outputPath, outputDev }`. `200 { pcm }`; `400` invalid body; `409 { error, pcm }` when the tone could not play (missing port, busy device).
- `POST /api/snapclient-instances/:id/tone` — AUTH. `200 { pcm }`; `404`; `409 { error, pcm }`.

Update the `POST /api/snapclient-instances` entry: body accepts `outputPath` + `outputDev` + `confirmedTone` (physical port) **or** `soundcard` (legacy name); `400` when neither, or when the service rejects the port (not connected, in use, tone not confirmed). Update `PUT /:id` the same way and the instance shape with `outputPath, outputDev, outputPort, lastStart, mixerCard`. Add `testOutputToneBodySchema` to the Zod schema list near line 39.

- [ ] **Step 4: Amend the spec**

In `docs/superpowers/specs/2026-12-02-physical-output-paths-design.md`, replace the paragraph starting `**Create/update:** create requires` with:

```markdown
**Create/update:** the UI always creates instances with `outputPath` +
`outputDev` and `confirmedTone: true`. The API still accepts a legacy
`soundcard` on create so existing scripts keep working. Update of a legacy
row may keep its `soundcard` (name, host, port and host ID edits keep
working) or switch to `outputPath` + `outputDev`. A new or changed
`outputPath` must currently exist in the listing.
```

and in the Server section add one line after the instance view paragraph:

```markdown
`mixerCard` (the card for the ALSA mixer endpoints) is the card ID for
legacy rows and the port's current card number for physical rows, or null
when the DAC is missing.
```

- [ ] **Step 5: Commit**

```bash
git add .github/workflows/release.yml docs/snapclient-outputs.md docs/api.md docs/superpowers/specs/2026-12-02-physical-output-paths-design.md
git commit -m "docs: explain physical snapclient outputs and ship the launcher in releases" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 9: Zone diagnostics (read-only)

Runs after Task 7 and before Task 8.

Why: on a multi-DAC host, audio from one zone was heard (partly) in another. This view shows, for every zone, which ALSA PCM it really uses right now and which process has that PCM open, so a shared PCM, a foreign holder (PipeWire, PulseAudio, a stray `aplay`), or two zones registered as the same Snapserver client become visible. It changes nothing on the host.

**Files:**
- Create: `server/src/services/snapclientDiagnostics.ts`
- Create: `server/src/services/snapclientDiagnostics.test.ts`
- Modify: `server/src/test-support/fakeAlsa.ts` (PCM `sub0/status` + `hw_params`, fake `/proc/<pid>`)
- Modify: `server/src/services/snapclientInstances.ts` (`diagnoseZones()` method)
- Modify: `server/src/services/snapclientInstances.test.ts` (one test)
- Modify: `shared/snapclientInstances.ts` (types)
- Modify: `server/src/routes/snapclientInstances.ts` (`GET /diagnostics`)
- Modify: `server/src/routes/snapclientInstances.test.ts` (one test)
- Modify: `client/src/stores/snapclientInstances.ts` (`diagnostics`, `fetchDiagnostics`)
- Create: `client/src/components/snapclient/OutputDiagnostics.vue`
- Create: `client/src/components/snapclient/__tests__/OutputDiagnostics.test.ts`
- Modify: `client/src/views/ClientDashboard.vue`
- Modify: `client/src/locales/en/clientDashboard.json`, `client/src/locales/es/clientDashboard.json`
- Modify: `docs/snapclient-outputs.md`, `docs/api.md`

**Interfaces:**
- Consumes: `cardNumberForPath(p, root)`, `cardNumberForId(id, root)`, `portLabel(p)` (Task 2); `SnapclientInstanceService(alsaRoot, stateDir)`, `rowToInstance`, `getInstanceStatus(id)` (Task 3); route-test helpers `call()` and `stub()` (Task 5); store `testInstanceTone` and dashboard `handleInstanceTone(inst)` (Task 6).
- Produces:
  - `diagnoseZones(zones: ZoneInput[], root = '/'): Promise<ZoneDiagnosis[]>`, `parsePcmStatus(text)`, `parseHwParams(text)`, `instanceIdFromCgroup(text)` in `snapclientDiagnostics.ts`.
  - Service method `snapclientInstanceService.diagnoseZones(): Promise<ZoneDiagnosis[]>`.
  - `GET /api/snapclient-instances/diagnostics` → `200 { zones: ZoneDiagnosis[] }`.
  - Store: `diagnostics: Ref<ZoneDiagnosis[]>`, `fetchDiagnostics(): Promise<void>` (throws on failure).
  - Component `OutputDiagnostics.vue` with props `{ zones: ZoneDiagnosis[]; loading: boolean; error: string }`, emits `refresh` and `tone(id: string)`.

**Data sources (all read-only, no commands run):**
- `/proc/asound/card<N>/pcm<D>p/sub<K>/status`: `closed`, or lines including `owner_pid   : <pid>`.
- `/proc/asound/card<N>/pcm<D>p/sub<K>/hw_params`: `closed`, or lines `format: S16_LE`, `channels: 2`, `rate: 48000 (48000/1)`.
- `/proc/<pid>/comm` (process name) and `/proc/<pid>/cgroup` (contains `/snapclient-manager-<id>.service` for processes of our units, launcher children included).

**Zone state rules:**
- `unverifiable`: legacy `soundcard` that is not `hw:`/`plughw:` with a card and device (e.g. `default`, `dmix`, `pulse`).
- `missing`: the port (or legacy card ID) is not present now.
- `stopped`: unit not `active`.
- `playing`: unit active and the PCM is open by a process in this instance's unit (or open with no `owner_pid` reported).
- `idle` («sin reproducción»): unit active and the PCM is closed, or held by someone else. Not an error: snapclient closes the PCM when nothing plays.

**Warnings:**
- `shared-pcm`: another zone resolves to the same `hw:N,D` now.
- `foreign-holder`: the PCM is open by a process that is not this zone's snapclient (another zone's snapclient, PipeWire, `aplay`, …).
- `duplicate-client`: another zone has the same Snapserver `host:port`, the same effective host ID (`hostId || id`, as in `buildEnvContent()`) and the same instance number.

- [ ] **Step 1: Extend `FakeAlsa`**

In `server/src/test-support/fakeAlsa.ts`, inside `addCard()`, right after the `writeFileSync(path.join(pcmDir, 'info'), …)` call for playback PCMs, add:

```ts
      mkdirSync(path.join(pcmDir, 'sub0'), { recursive: true });
      writeFileSync(path.join(pcmDir, 'sub0', 'status'), 'closed\n');
      writeFileSync(path.join(pcmDir, 'sub0', 'hw_params'), 'closed\n');
```

Add these methods to the class (before `cleanup()`):

```ts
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
```

- [ ] **Step 2: Write the failing diagnostics tests**

`server/src/services/snapclientDiagnostics.test.ts`:

```ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeAlsa } from '../test-support/fakeAlsa';
import {
  diagnoseZones,
  parsePcmStatus,
  parseHwParams,
  instanceIdFromCgroup,
  type ZoneInput,
} from './snapclientDiagnostics';

const APPLE = 'USB-C to 3.5mm Headphone Jack Adapter';
const PORT_A = 'pci-0000:00:14.0-usb-0:1.2:1.0';
const PORT_B = 'pci-0000:00:14.0-usb-0:1.3:1.0';
const unit = (id: string) => `snapclient-manager-${id}.service`;

function twoDacs(): FakeAlsa {
  return new FakeAlsa()
    .addCard({ number: 1, id: 'A', name: APPLE, playback: [{ device: 0, name: 'USB Audio' }] })
    .addCard({ number: 2, id: 'A_1', name: APPLE, playback: [{ device: 0, name: 'USB Audio' }] })
    .link(PORT_A, 1)
    .link(PORT_B, 2);
}

function zone(over: Partial<ZoneInput> = {}): ZoneInput {
  return {
    id: 'z1', name: 'Spa', host: '127.0.0.1', port: 1704, soundcard: 'hw:1,0', hostId: null, instanceNum: 1,
    outputPath: PORT_A, outputDev: 0, status: 'active', ...over,
  };
}

test('parsePcmStatus(): closed, open with owner, open without owner', () => {
  assert.deepEqual(parsePcmStatus('closed\n'), { open: false, ownerPid: null });
  assert.deepEqual(parsePcmStatus('state: RUNNING\nowner_pid   : 4321\ntrigger_time: 1.0\n'), { open: true, ownerPid: 4321 });
  assert.deepEqual(parsePcmStatus('state: PREPARED\n'), { open: true, ownerPid: null });
});

test('parseHwParams(): closed and open', () => {
  assert.equal(parseHwParams('closed\n'), null);
  assert.deepEqual(
    parseHwParams('access: RW_INTERLEAVED\nformat: S24_3LE\nsubformat: STD\nchannels: 2\nrate: 44100 (44100/1)\n'),
    { format: 'S24_3LE', rate: 44100, channels: 2 },
  );
});

test('instanceIdFromCgroup(): v2, v1 and foreign cgroups', () => {
  assert.equal(instanceIdFromCgroup('0::/system.slice/snapclient-manager-3f2a-b1.service\n'), '3f2a-b1');
  assert.equal(instanceIdFromCgroup('12:pids:/x\n1:name=systemd:/system.slice/snapclient-manager-inst-1700000000000.service\n'), 'inst-1700000000000');
  assert.equal(instanceIdFromCgroup('0::/system.slice/pipewire.service\n'), null);
});

test('playing: own snapclient holds the PCM; format and rate shown', async () => {
  const alsa = twoDacs().addProcess(500, 'snapclient', unit('z1')).setPcmOpen(1, 0, 500);
  try {
    const [d] = await diagnoseZones([zone()], alsa.root);
    assert.equal(d.state, 'playing');
    assert.equal(d.pcm, 'hw:1,0');
    assert.equal(d.savedOutput, PORT_A);
    assert.equal(d.outputPort, 'USB 1.2');
    assert.equal(d.snapclientPid, 500);
    assert.deepEqual(d.holder, { pid: 500, process: 'snapclient', instanceId: 'z1', instanceName: 'Spa' });
    assert.deepEqual(d.stream, { format: 'S16_LE', rate: 48000, channels: 2 });
    assert.deepEqual(d.warnings, []);
  } finally {
    alsa.cleanup();
  }
});

test('idle: snapclient running and PCM free is not an error', async () => {
  const alsa = twoDacs().addProcess(500, 'snapclient', unit('z1'));
  try {
    const [d] = await diagnoseZones([zone()], alsa.root);
    assert.equal(d.state, 'idle');
    assert.equal(d.snapclientPid, 500);
    assert.equal(d.holder, null);
    assert.equal(d.stream, null);
    assert.deepEqual(d.warnings, []);
  } finally {
    alsa.cleanup();
  }
});

test('stopped and missing', async () => {
  const alsa = twoDacs();
  try {
    const [stopped, missing] = await diagnoseZones(
      [zone({ status: 'inactive' }), zone({ id: 'z2', name: 'Patio', outputPath: 'pci-0000:00:14.0-usb-0:9.9:1.0' })],
      alsa.root,
    );
    assert.equal(stopped.state, 'stopped');
    assert.equal(stopped.snapclientPid, null);
    assert.equal(missing.state, 'missing');
    assert.equal(missing.pcm, null);
  } finally {
    alsa.cleanup();
  }
});

test('follows the port when the card number changes', async () => {
  const alsa = twoDacs().link(PORT_A, 2);
  try {
    const [d] = await diagnoseZones([zone()], alsa.root);
    assert.equal(d.pcm, 'hw:2,0');
  } finally {
    alsa.cleanup();
  }
});

test('foreign process holding the PCM is flagged', async () => {
  const alsa = twoDacs().addProcess(500, 'snapclient', unit('z1')).addProcess(700, 'pipewire').setPcmOpen(1, 0, 700);
  try {
    const [d] = await diagnoseZones([zone()], alsa.root);
    assert.equal(d.state, 'idle');
    assert.deepEqual(d.holder, { pid: 700, process: 'pipewire', instanceId: null, instanceName: null });
    assert.deepEqual(d.warnings, [{ kind: 'foreign-holder', pid: 700, process: 'pipewire', instanceName: null }]);
  } finally {
    alsa.cleanup();
  }
});

test('two zones on the same PCM: shared-pcm on both, foreign-holder on the one not playing', async () => {
  const alsa = twoDacs()
    .addProcess(500, 'snapclient', unit('z1'))
    .addProcess(600, 'snapclient', unit('z2'))
    .setPcmOpen(1, 0, 600);
  try {
    const [spa, cocina] = await diagnoseZones(
      [zone(), zone({ id: 'z2', name: 'Cocina', outputPath: null, outputDev: null, soundcard: 'hw:CARD=A,DEV=0' })],
      alsa.root,
    );
    assert.equal(cocina.pcm, 'hw:1,0');
    assert.equal(cocina.state, 'playing');
    assert.deepEqual(cocina.warnings, [{ kind: 'shared-pcm', pcm: 'hw:1,0', others: [{ id: 'z1', name: 'Spa' }] }]);
    assert.equal(spa.state, 'idle');
    assert.deepEqual(spa.warnings, [
      { kind: 'shared-pcm', pcm: 'hw:1,0', others: [{ id: 'z2', name: 'Cocina' }] },
      { kind: 'foreign-holder', pid: 600, process: 'snapclient', instanceName: 'Cocina' },
    ]);
  } finally {
    alsa.cleanup();
  }
});

test('same host ID + instance on the same server is flagged; another server is not', async () => {
  const alsa = twoDacs();
  try {
    const [a, b, c] = await diagnoseZones(
      [
        zone({ hostId: 'wyse' }),
        zone({ id: 'z2', name: 'Cocina', hostId: 'wyse', outputPath: PORT_B }),
        zone({ id: 'z3', name: 'Bar', hostId: 'wyse', port: 1804, outputPath: null, outputDev: null, soundcard: 'default' }),
      ],
      alsa.root,
    );
    assert.deepEqual(a.warnings, [
      { kind: 'duplicate-client', hostId: 'wyse', instanceNum: 1, server: '127.0.0.1:1704', others: [{ id: 'z2', name: 'Cocina' }] },
    ]);
    assert.equal(b.warnings.length, 1);
    assert.deepEqual(c.warnings, []);
    assert.equal(c.state, 'unverifiable');
    assert.equal(c.pcm, null);
    assert.equal(c.savedOutput, 'default');
  } finally {
    alsa.cleanup();
  }
});
```

- [ ] **Step 3: Run to verify they fail**

Run: `cd server && LOG_LEVEL=silent node --test --require ts-node/register src/services/snapclientDiagnostics.test.ts`
Expected: FAIL (`Cannot find module './snapclientDiagnostics'`).

- [ ] **Step 4: Write `snapclientDiagnostics.ts`**

`server/src/services/snapclientDiagnostics.ts`:

```ts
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

const UNIT_IN_CGROUP = /\/snapclient-manager-([A-Za-z0-9_-]+)\.service(?:\/|$)/m;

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

const HW_NAME = /^(?:plug)?hw:(?:CARD=)?([^,]+),(?:DEV=)?(\d+)$/;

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
```

- [ ] **Step 5: Run to verify they pass**

Run: `cd server && LOG_LEVEL=silent node --test --require ts-node/register src/services/snapclientDiagnostics.test.ts`
Expected: all PASS. Also re-run `src/services/snapclientLaunch.test.ts` and `src/services/snapclientOutputs.test.ts` (FakeAlsa changed): PASS.

- [ ] **Step 6: Service method + test**

In `server/src/services/snapclientInstances.ts`, add the import:

```ts
import { diagnoseZones as buildDiagnosis, type ZoneDiagnosis } from './snapclientDiagnostics';
```

and this method in `SnapclientInstanceService` (after `listOutputs()`):

```ts
  /** Read-only: the PCM each zone uses now and who holds it. */
  async diagnoseZones(): Promise<ZoneDiagnosis[]> {
    const rows = (db.prepare('SELECT * FROM snapclient_instances ORDER BY created_at ASC').all() as any[]).map(rowToInstance);
    const zones = await Promise.all(
      rows.map(async r => ({ ...r, status: (await this.getInstanceStatus(r.id)) ?? 'unknown' })),
    );
    return buildDiagnosis(zones, this.alsaRoot);
  }
```

Append to `server/src/services/snapclientInstances.test.ts` (uses the file's existing `twoDacs`, `PORT_A`, `makeService`, `stubAllPlatformCalls`, `uniqueName`):

```ts
test('diagnoseZones(): reports the resolved PCM and the unit state of each instance', async () => {
  const alsa = twoDacs();
  const { service } = makeService(alsa);
  const restore = stubAllPlatformCalls([]);
  let id = '';
  try {
    const inst = await service.createInstance({
      name: uniqueName('diag'), host: '127.0.0.1', port: 1704, outputPath: PORT_A, outputDev: 0, confirmedTone: true,
    });
    id = inst.id;
    const zones = await service.diagnoseZones();
    const z = zones.find(d => d.id === id)!;
    assert.equal(z.pcm, 'hw:1,0');
    assert.equal(z.serviceState, 'inactive');
    assert.equal(z.state, 'stopped');
  } finally {
    if (id) await service.deleteInstance(id);
    restore();
    alsa.cleanup();
  }
});
```

Run: `cd server && LOG_LEVEL=silent node --test --require ts-node/register src/services/snapclientInstances.test.ts`
Expected: all PASS.

- [ ] **Step 7: Shared types**

Append to `shared/snapclientInstances.ts`:

```ts
/** As returned by GET /api/snapclient-instances/diagnostics (read-only). */
export type ZoneState = 'playing' | 'idle' | 'stopped' | 'missing' | 'unverifiable';

export type ZoneWarning =
  | { kind: 'shared-pcm'; pcm: string; others: { id: string; name: string }[] }
  | { kind: 'foreign-holder'; pid: number; process: string | null; instanceName: string | null }
  | { kind: 'duplicate-client'; hostId: string; instanceNum: number; server: string; others: { id: string; name: string }[] };

export interface ZoneDiagnosis {
  id: string;
  name: string;
  savedOutput: string;
  outputPort: string | null;
  outputDev: number | null;
  pcm: string | null;
  serviceState: string;
  snapclientPid: number | null;
  holder: { pid: number | null; process: string | null; instanceId: string | null; instanceName: string | null } | null;
  stream: { format: string | null; rate: number | null; channels: number | null } | null;
  state: ZoneState;
  warnings: ZoneWarning[];
}
```

- [ ] **Step 8: Route + test**

In `server/src/routes/snapclientInstances.ts`, add right after the `GET /outputs` route:

```ts
// Read-only: the PCM each zone uses now and which process holds it.
router.get('/diagnostics', async (_req: Request, res: Response) => {
  try {
    res.json({ zones: await snapclientInstanceService.diagnoseZones() });
  } catch (err: any) {
    sendError(res, err);
  }
});
```

Append to `server/src/routes/snapclientInstances.test.ts`:

```ts
test('GET /diagnostics returns the zones', async () => {
  const restore = stub('diagnoseZones', async () => [{ id: 'z1', name: 'Spa', state: 'idle', warnings: [] }]);
  try {
    const r = await call('GET', '/diagnostics');
    assert.equal(r.status, 200);
    assert.equal(r.body.zones[0].state, 'idle');
  } finally {
    restore();
  }
});
```

Run: `cd server && LOG_LEVEL=silent node --test --require ts-node/register src/routes/snapclientInstances.test.ts && npm run build`
Expected: PASS; build OK.

- [ ] **Step 9: Commit the server part**

```bash
git add server/src/test-support/fakeAlsa.ts server/src/services/snapclientDiagnostics.ts server/src/services/snapclientDiagnostics.test.ts server/src/services/snapclientInstances.ts server/src/services/snapclientInstances.test.ts shared/snapclientInstances.ts server/src/routes/snapclientInstances.ts server/src/routes/snapclientInstances.test.ts
git commit -m "feat(snapclient): read-only diagnostics of who holds each zone's PCM" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

- [ ] **Step 10: Locale strings**

Add to `client/src/locales/en/clientDashboard.json` (inside the top-level object):

```json
  "diagnostics": "Output diagnostics",
  "diagnosticsDescription": "Read-only. Which sound output each zone uses right now and who has it open.",
  "diagRefresh": "Refresh",
  "diagSavedOutput": "Saved output",
  "diagPcm": "ALSA PCM",
  "diagSnapclientPid": "Snapclient PID",
  "diagHolder": "Opened by",
  "diagStream": "Format",
  "diagFree": "Nobody",
  "diagNotRunning": "Not running",
  "diagStatePlaying": "Playing",
  "diagStateIdle": "Not playing",
  "diagStateStopped": "Stopped",
  "diagStateMissing": "DAC missing",
  "diagStateUnverifiable": "Can't verify (ALSA name without a fixed card)",
  "diagSharedPcm": "{pcm} is also the output of: {others}",
  "diagHeldByZone": "Held by the snapclient of {zone} (PID {pid})",
  "diagHeldByProcess": "Held by another process: {process} (PID {pid})",
  "diagDuplicateClient": "Same host ID {hostId} and instance {instance} on {server} as: {others}",
  "diagNoZones": "No zones yet.",
  "diagLoadFailed": "Could not read the diagnostics: {error}"
```

Add to `client/src/locales/es/clientDashboard.json`:

```json
  "diagnostics": "Diagnóstico de salidas",
  "diagnosticsDescription": "Solo lectura. Qué salida de sonido usa ahora cada zona y quién la tiene abierta.",
  "diagRefresh": "Actualizar",
  "diagSavedOutput": "Salida guardada",
  "diagPcm": "PCM ALSA",
  "diagSnapclientPid": "PID de Snapclient",
  "diagHolder": "Abierto por",
  "diagStream": "Formato",
  "diagFree": "Nadie",
  "diagNotRunning": "No está corriendo",
  "diagStatePlaying": "Reproduciendo",
  "diagStateIdle": "Sin reproducción",
  "diagStateStopped": "Detenida",
  "diagStateMissing": "Falta el DAC",
  "diagStateUnverifiable": "No verificable (nombre ALSA sin tarjeta fija)",
  "diagSharedPcm": "{pcm} también es la salida de: {others}",
  "diagHeldByZone": "Lo tiene abierto el snapclient de {zone} (PID {pid})",
  "diagHeldByProcess": "Lo tiene abierto otro proceso: {process} (PID {pid})",
  "diagDuplicateClient": "Mismo host ID {hostId} e instancia {instance} en {server} que: {others}",
  "diagNoZones": "Todavía no hay zonas.",
  "diagLoadFailed": "No se pudo leer el diagnóstico: {error}"
```

- [ ] **Step 11: Store**

In `client/src/stores/snapclientInstances.ts`, add `ZoneDiagnosis` and `ZoneWarning` to the shared type import and the re-export (`export type { …, ZoneDiagnosis, ZoneWarning };`), and add inside the store:

```ts
  const diagnostics = ref<ZoneDiagnosis[]>([]);

  /** Throws with the server's message; the caller shows it. */
  async function fetchDiagnostics() {
    const data = await fetchApi<{ zones: ZoneDiagnosis[] }>('/snapclient-instances/diagnostics');
    diagnostics.value = data.zones;
  }
```

and add `diagnostics, fetchDiagnostics` to the returned object.

- [ ] **Step 12: Write the failing component test**

`client/src/components/snapclient/__tests__/OutputDiagnostics.test.ts`:

```ts
import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import OutputDiagnostics from '../OutputDiagnostics.vue';
import { createTestI18n } from '../../../test/mountView';
import type { ZoneDiagnosis } from '../../../stores/snapclientInstances';

const base: ZoneDiagnosis = {
  id: 'z1', name: 'Spa', savedOutput: 'pci-0000:00:14.0-usb-0:1.2:1.0', outputPort: 'USB 1.2', outputDev: 0,
  pcm: 'hw:1,0', serviceState: 'active', snapclientPid: 500, holder: null, stream: null, state: 'idle', warnings: [],
};

function render(zones: Partial<ZoneDiagnosis>[], extra: { loading?: boolean; error?: string } = {}) {
  return mount(OutputDiagnostics, {
    props: { zones: zones.map(z => ({ ...base, ...z })), loading: extra.loading ?? false, error: extra.error ?? '' },
    global: { plugins: [createTestI18n()] },
  });
}

describe('OutputDiagnostics', () => {
  it('running snapclient with a free PCM reads "Not playing", not an error', () => {
    const w = render([{}]);
    expect(w.text()).toContain('Not playing');
    expect(w.text()).toContain('Nobody');
    expect(w.text()).toContain('hw:1,0');
    expect(w.text()).toContain('500');
    expect(w.find('[data-test="diag-warning"]').exists()).toBe(false);
  });

  it('playing: shows the holder and the stream format', () => {
    const w = render([{
      state: 'playing',
      holder: { pid: 500, process: 'snapclient', instanceId: 'z1', instanceName: 'Spa' },
      stream: { format: 'S16_LE', rate: 48000, channels: 2 },
    }]);
    expect(w.text()).toContain('Playing');
    expect(w.text()).toContain('snapclient (PID 500)');
    expect(w.text()).toContain('S16_LE · 48000 Hz · 2 ch');
  });

  it('shows every warning kind', () => {
    const w = render([{
      warnings: [
        { kind: 'shared-pcm', pcm: 'hw:1,0', others: [{ id: 'z2', name: 'Cocina' }] },
        { kind: 'foreign-holder', pid: 700, process: 'pipewire', instanceName: null },
        { kind: 'foreign-holder', pid: 600, process: 'snapclient', instanceName: 'Cocina' },
        { kind: 'duplicate-client', hostId: 'wyse', instanceNum: 1, server: '127.0.0.1:1704', others: [{ id: 'z2', name: 'Cocina' }] },
      ],
    }]);
    const text = w.findAll('[data-test="diag-warning"]').map(n => n.text());
    expect(text).toEqual([
      'hw:1,0 is also the output of: Cocina',
      'Held by another process: pipewire (PID 700)',
      'Held by the snapclient of Cocina (PID 600)',
      'Same host ID wyse and instance 1 on 127.0.0.1:1704 as: Cocina',
    ]);
  });

  it('stopped zone without snapclient shows "Not running"', () => {
    const w = render([{ state: 'stopped', serviceState: 'inactive', snapclientPid: null }]);
    expect(w.text()).toContain('Stopped');
    expect(w.text()).toContain('Not running');
  });

  it('emits tone with the zone id and refresh', async () => {
    const w = render([{}]);
    await w.find('[data-test="diag-tone"]').trigger('click');
    await w.find('[data-test="diag-refresh"]').trigger('click');
    expect(w.emitted('tone')).toEqual([['z1']]);
    expect(w.emitted('refresh')).toHaveLength(1);
  });

  it('shows the load error and the empty state', () => {
    expect(render([], { error: 'boom' }).text()).toContain('Could not read the diagnostics: boom');
    expect(render([]).text()).toContain('No zones yet.');
  });
});
```

Run: `cd client && npx vitest run src/components/snapclient/__tests__/OutputDiagnostics.test.ts`
Expected: FAIL (component missing).

- [ ] **Step 13: Write `OutputDiagnostics.vue`**

`client/src/components/snapclient/OutputDiagnostics.vue`:

```vue
<script setup lang="ts">
// Read-only: which ALSA PCM each zone uses now and who has it open.
import { useI18n } from 'vue-i18n';
import type { ZoneDiagnosis, ZoneWarning } from '../../stores/snapclientInstances';

defineProps<{ zones: ZoneDiagnosis[]; loading: boolean; error: string }>();
const emit = defineEmits<{ refresh: []; tone: [id: string] }>();
const { t } = useI18n({ useScope: 'global' });

const STATE_LABEL: Record<ZoneDiagnosis['state'], string> = {
  playing: 'clientDashboard.diagStatePlaying',
  idle: 'clientDashboard.diagStateIdle',
  stopped: 'clientDashboard.diagStateStopped',
  missing: 'clientDashboard.diagStateMissing',
  unverifiable: 'clientDashboard.diagStateUnverifiable',
};

const STATE_CLASS: Record<ZoneDiagnosis['state'], string> = {
  playing: 'text-success bg-success/10 border-success/20',
  idle: 'text-text-muted bg-inset border-line',
  stopped: 'text-text-muted bg-inset border-line',
  missing: 'text-danger bg-danger/10 border-danger/20',
  unverifiable: 'text-warning bg-warning/10 border-warning/20',
};

function streamText(z: ZoneDiagnosis): string {
  if (!z.stream) return '—';
  const parts = [
    z.stream.format,
    z.stream.rate ? `${z.stream.rate} Hz` : null,
    z.stream.channels ? `${z.stream.channels} ch` : null,
  ].filter(Boolean);
  return parts.length ? parts.join(' · ') : '—';
}

function holderText(z: ZoneDiagnosis): string {
  if (!z.holder) return t('clientDashboard.diagFree');
  const who = z.holder.process ?? '?';
  return z.holder.pid === null ? who : `${who} (PID ${z.holder.pid})`;
}

function warningText(w: ZoneWarning): string {
  switch (w.kind) {
    case 'shared-pcm':
      return t('clientDashboard.diagSharedPcm', { pcm: w.pcm, others: w.others.map(o => o.name).join(', ') });
    case 'foreign-holder':
      return w.instanceName
        ? t('clientDashboard.diagHeldByZone', { zone: w.instanceName, pid: w.pid })
        : t('clientDashboard.diagHeldByProcess', { process: w.process ?? '?', pid: w.pid });
    case 'duplicate-client':
      return t('clientDashboard.diagDuplicateClient', {
        hostId: w.hostId,
        instance: w.instanceNum,
        server: w.server,
        others: w.others.map(o => o.name).join(', '),
      });
  }
}
</script>

<template>
  <div class="space-y-3">
    <div class="flex justify-end">
      <button
        type="button"
        data-test="diag-refresh"
        class="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border border-line bg-brand-surface text-xs font-semibold text-text-main hover:bg-line disabled:opacity-50"
        :disabled="loading"
        @click="emit('refresh')"
      >
        <span class="material-symbols-outlined text-[0.95rem]" :class="loading ? 'animate-spin' : ''" aria-hidden="true">refresh</span>
        {{ t('clientDashboard.diagRefresh') }}
      </button>
    </div>

    <p v-if="error" class="text-xs text-danger" role="alert">{{ t('clientDashboard.diagLoadFailed', { error }) }}</p>
    <p v-else-if="zones.length === 0" class="text-xs text-text-muted">{{ t('clientDashboard.diagNoZones') }}</p>

    <div v-for="z in zones" :key="z.id" class="p-3 rounded-xl bg-inset border border-line space-y-2">
      <div class="flex items-center justify-between gap-2">
        <p class="text-sm font-bold text-text-main truncate">{{ z.name }}</p>
        <div class="flex items-center gap-2">
          <span class="px-1.5 py-0.5 rounded border text-[10px] font-semibold" :class="STATE_CLASS[z.state]">{{ t(STATE_LABEL[z.state]) }}</span>
          <button
            type="button"
            data-test="diag-tone"
            class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md border border-line text-[10px] font-semibold text-text-main hover:bg-line"
            @click="emit('tone', z.id)"
          >
            <span class="material-symbols-outlined text-[0.85rem]" aria-hidden="true">graphic_eq</span>
            {{ t('clientDashboard.testTone') }}
          </button>
        </div>
      </div>

      <dl class="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-[11px]">
        <dt class="text-text-muted">{{ t('clientDashboard.diagSavedOutput') }}</dt>
        <dd class="font-mono text-text-main break-all">
          <span v-if="z.outputPort" class="font-sans font-semibold">{{ z.outputPort }} · </span>{{ z.savedOutput }}<span v-if="z.outputDev !== null"> · PCM {{ z.outputDev }}</span>
        </dd>
        <dt class="text-text-muted">{{ t('clientDashboard.diagPcm') }}</dt>
        <dd class="font-mono text-text-main">{{ z.pcm ?? '—' }}</dd>
        <dt class="text-text-muted">{{ t('clientDashboard.diagSnapclientPid') }}</dt>
        <dd class="font-mono text-text-main">{{ z.snapclientPid ?? t('clientDashboard.diagNotRunning') }}</dd>
        <dt class="text-text-muted">{{ t('clientDashboard.diagHolder') }}</dt>
        <dd class="font-mono text-text-main">{{ holderText(z) }}</dd>
        <dt class="text-text-muted">{{ t('clientDashboard.diagStream') }}</dt>
        <dd class="font-mono text-text-main">{{ streamText(z) }}</dd>
      </dl>

      <ul v-if="z.warnings.length" class="space-y-1">
        <li
          v-for="(w, i) in z.warnings"
          :key="i"
          class="flex items-start gap-1.5 px-2 py-1 rounded-md bg-warning/10 border border-warning/20 text-warning text-[11px]"
        >
          <span class="material-symbols-outlined text-[0.9rem]" aria-hidden="true">warning</span>
          <span data-test="diag-warning">{{ warningText(w) }}</span>
        </li>
      </ul>
    </div>
  </div>
</template>
```

The `data-test="diag-warning"` sits on the message span so the icon ligature text (`warning`) is not part of it.

Run: `cd client && npx vitest run src/components/snapclient/__tests__/OutputDiagnostics.test.ts`
Expected: all PASS.

- [ ] **Step 14: Wire the dashboard**

In `client/src/views/ClientDashboard.vue`:

Import:

```ts
import OutputDiagnostics from '../components/snapclient/OutputDiagnostics.vue';
```

Script, next to `handleInstanceTone`:

```ts
const diagLoading = ref(false);
const diagError = ref('');

async function loadDiagnostics() {
  diagLoading.value = true;
  diagError.value = '';
  try {
    await instanceStore.fetchDiagnostics();
  } catch (err: any) {
    diagError.value = err.message;
  } finally {
    diagLoading.value = false;
  }
}

function handleDiagnosticTone(id: string) {
  const inst = instanceStore.instances.find(i => i.id === id);
  if (inst) void handleInstanceTone(inst);
}
```

At the end of the `onMounted` callback add `void loadDiagnostics();`. In `handleDelete` and after a successful save in the modal (where `fetchOutputs()` is called), also call `void loadDiagnostics();`.

Template: directly after the closing `</section>` of the instances section (the one whose `SectionHeader` title uses `clientDashboard.outputInstances`), still inside `<template v-if="systemStore.installedPackages.snapclient">`, add:

```vue
        <section v-if="instanceStore.instances.length > 0" class="space-y-4">
          <SectionHeader :title="t('clientDashboard.diagnostics')" :description="t('clientDashboard.diagnosticsDescription')" />
          <OutputDiagnostics
            :zones="instanceStore.diagnostics"
            :loading="diagLoading"
            :error="diagError"
            @refresh="loadDiagnostics"
            @tone="handleDiagnosticTone"
          />
        </section>
```

Run: `cd client && npx vue-tsc -b && npx vitest run`
Expected: no type errors; all tests PASS. If a dashboard smoke test mocks the store without `fetchDiagnostics`/`diagnostics`, add `diagnostics: []` and a resolved `fetchDiagnostics` to its mock.

- [ ] **Step 15: Docs**

Append to `docs/snapclient-outputs.md`, before "Useful commands on the host":

```markdown
## Output diagnostics

The **Output diagnostics** section on the client dashboard is read-only.
For each zone it shows the saved output, the ALSA PCM it resolves to now,
the PID of its snapclient, the process that has that PCM open, and the
format and rate in use.

- **Not playing** while snapclient runs and the PCM is free is normal:
  snapclient closes the device when nothing plays.
- **… is also the output of: …** — two zones resolve to the same PCM.
  One of them is on the wrong port; fix it with **Switch to physical port**
  or by choosing another port.
- **Held by another process** — something else (PipeWire, PulseAudio,
  `aplay`, …) has the zone's DAC open. Stop it or exclude that card from it.
- **Held by the snapclient of …** — another zone plays on this DAC.
- **Same host ID … and instance …** — two zones register as the same
  Snapserver client, so the server mixes up their groups and volumes. Give
  one of them another host ID.

Use **Test tone** on each row to check which room the zone plays in. While
the zone itself plays, its DAC is busy and the tone reports it.
```

In `docs/api.md`, "Snapclient instances" section, add following the file's format:

- `GET /api/snapclient-instances/diagnostics` — AUTH. Read-only. Response `{ zones: ZoneDiagnosis[] }`; fields `id, name, savedOutput, outputPort, outputDev, pcm, serviceState, snapclientPid, holder { pid, process, instanceId, instanceName } | null, stream { format, rate, channels } | null, state ('playing' | 'idle' | 'stopped' | 'missing' | 'unverifiable'), warnings[]` with kinds `shared-pcm`, `foreign-holder`, `duplicate-client`.

- [ ] **Step 16: Commit the client part and docs**

```bash
git add client/src/stores/snapclientInstances.ts client/src/components/snapclient/OutputDiagnostics.vue client/src/components/snapclient/__tests__/OutputDiagnostics.test.ts client/src/views/ClientDashboard.vue client/src/locales/en/clientDashboard.json client/src/locales/es/clientDashboard.json docs/snapclient-outputs.md docs/api.md
git commit -m "feat(client): show zone output diagnostics on the client dashboard" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

If a dashboard smoke test changed, add it to this commit too.

---

### Task 8: Full verification

**Files:** none changed unless a check fails.

- [ ] **Step 1: Server**

Run: `cd server && npm run build && npm test`
Expected: build OK; every test file passes (`snapclientLaunch`, `snapclientOutputs`, `snapclientInstances`, routes, migrations and the rest).

- [ ] **Step 2: Client**

Run: `cd client && npx vue-tsc -b && npx vitest run && npm run build`
Expected: no type errors, all tests pass, build OK.

- [ ] **Step 3: Lint and repo checks**

Run from the repo root:

```bash
npx eslint server/src client/src shared
./client/scripts/check-theme-tokens.sh
./scripts/check-no-shell-injection.sh
sh -n server/scripts/snapclient-launch.sh
git ls-files -s server/scripts/snapclient-launch.sh
```

Expected: eslint 0 errors; both check scripts pass; `sh -n` silent; file mode `100755`.

- [ ] **Step 4: Spec checklist**

Confirm each against the code and tests, and fix anything missing:

- Same port resolves from `controlC0` to `controlC2` (launcher test + `testOutputTone()` test).
- Missing DAC never starts another output (launcher "missing" test, `fail` paths never reach snapclient).
- Existing instances keep starting: legacy unit/env byte-for-byte tests.
- `host_id` / `instance_num` kept on switch (service test).
- `usb`/`usbv2` shown once; usbv2-only port works (outputs + launcher tests).
- Tone uses the launcher's resolution; busy error shown (service tests).
- Panel shows saved path and last-start PCM (`InstanceOutputSummary` tests).
- Launcher shipped in releases (`release.yml`).
- Diagnostics: per zone saved path, resolved PCM, snapclient PID, PCM holder, format/rate; warnings for shared PCM, foreign holder and duplicate host ID + instance; idle shows "Not playing"/«Sin reproducción» (Task 9 tests).

---

## After this plan

1. Open a PR from `feat/physical-output-paths` to `main` and merge it after review.
2. Rebase `feat/minimal-privilege-phase-1` on the new `main`. Expected conflict: both branches change `buildServiceContent()`; resolve it by adding phase 1's `User=`/`Group=` lines to **both** branches (legacy and physical). Its startup migration compares a unit's `ExecStart` with `buildServiceContent(instance)` for the same instance, which now returns the legacy or the launcher form as appropriate, so that check keeps working; its `rowToInstance`-style object must include `outputPath`/`outputDev` (read `output_path`/`output_dev`). With `User=snapaudio`, systemd creates the `RuntimeDirectory` owned by `snapaudio`, so the state file keeps working. Re-run its tests, check `snapaudio` (group `audio`) can read `/dev/snd/by-path` and `/proc/asound` and open `hw:N,D`, then bring it to `main`.
3. Validate on the Wyse with `docs/snapclient-outputs.md`.
