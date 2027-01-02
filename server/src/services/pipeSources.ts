import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { randomUUID } from 'crypto';
import db from '../database';
import { logger } from '../logger';
import { configService } from './config';
import { run, needsSudo, ExecError } from '../platform/exec';
import {
  control as systemdControl,
  activeState,
  isActive as systemdIsActive,
  daemonReload,
  logs as systemdLogs,
  assertValidUnitName,
} from '../platform/systemd';
import { installPrivilegedFile, readTextFile } from '../platform/files';
import { mentionsPath } from '../utils/pathRef';
import { safeDecodeURIComponent } from '../utils/uri';
import {
  assertProtectedDirectivesUnchanged,
  directiveValues,
  escapeSpecifiers,
  unitText,
  unprivilegedUserExists,
  UNPRIVILEGED_GROUP,
  UNPRIVILEGED_USER,
} from '../platform/unitFile';

export type PipeSourceType = 'radio' | 'mpd';

export interface PipeSource {
  id: string;
  name: string;
  type: PipeSourceType;
  url: string;
  reconnect: boolean;
  reconnectStreamed: boolean;
  reconnectAtEof: boolean;
  reconnectDelayMax: number;
  idleThreshold: number;
  enabled: boolean;
  createdAt: string;
}

export interface PipeSourceWithStatus extends PipeSource {
  status: string;
  fifoPath: string;
  serviceName: string;
}

export interface ExistingService {
  name: string;
  filePath: string;
  url: string;
  reconnect: boolean;
  reconnectStreamed: boolean;
  reconnectAtEof: boolean;
  reconnectDelayMax: number;
  isActive: boolean;
}

export interface DiscoveredPipe {
  name: string;
  fifoPath: string;
  sourceUri: string;
  idleThreshold: number;
  detectedType: PipeSourceType;
  existingService: ExistingService | null;
}

export interface AdoptInput extends Omit<PipeSource, 'id' | 'createdAt'> {
  existingServiceName?: string;
  /** FIFO of the discovered source being imported. */
  fifoPath?: string;
}

/** The request cannot be met as sent; routes answer 400 with this message. */
export class PipeSourceInputError extends Error {}

// Task 27: this file's console.log/warn/error call sites migrated to a
// pino child logger, prioritized per the task brief as one of the
// highest-value targets. Used by both the module-level functions below
// (e.g. verifyRadioServiceContent()) and PipeSourceService's own methods.
// The literal "[pipeSources]" text prefixes these messages used to carry
// are dropped -- redundant with the structured `component: "pipeSources"`
// field every line from this logger already carries.
//
// Exported (not module-private) so pipeSources.test.ts's existing
// "a warning gets logged" tests (predating this task, when they stubbed
// `console.warn` directly) can keep asserting on that behavior -- they now
// monkey-patch `log.warn`/`log.error` on this SAME shared object instead.
// This works because they mutate a property on the object every internal
// call site also holds a reference to, not because reassigning the
// export binding itself would be visible internally (it wouldn't be, for
// a same-module `const` -- see pipeSources.test.ts's comment at the two
// call sites that do this for the full explanation).
export const log = logger.child({ component: 'pipeSources' });

// ---- slug helpers ----
function underscoreSlug(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
}

function hyphenSlug(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

// ---- Task 26, Part 3: slug-collision validation helpers ----
//
// underscoreSlug() and hyphenSlug() above both collapse runs of
// non-alphanumeric characters via the SAME `[^a-z0-9]+` character class --
// they only differ in the separator they join on ('_' vs '-'). That means
// two names produce the same underscoreSlug() if and only if they also
// produce the same hyphenSlug(): checking one is sufficient to detect a
// collision under either. It also means a name collapses to '' under one
// if and only if it collapses to '' under the other (zero alphanumeric
// characters in the name -- e.g. "!!!" or "---").

/** True iff `name`'s slug would be empty -- i.e. it has zero alphanumeric
 * characters, which would produce an ambiguous/broken FIFO path
 * (`/run/snapcast-manager/snapfifo_`) or systemd unit name
 * (`snapcast-radio-.service`). */
function hasEmptySlug(name: string): boolean {
  return underscoreSlug(name) === '';
}

/** True iff `nameA` and `nameB` would produce the same slug (e.g. "My
 * Radio" and "my-radio" both slug to "my_radio"/"my-radio"). */
function slugsCollide(nameA: string, nameB: string): boolean {
  return underscoreSlug(nameA) === underscoreSlug(nameB);
}

// ---- Task 26, Part 2: /proc/<pid>/stat process-state parsing ----

/**
 * Extracts the process-state field (the third whitespace-separated field)
 * from the raw contents of a `/proc/<pid>/stat` file. Exported standalone
 * (not inlined into getZombieCount()) specifically so this parsing logic
 * stays independently unit-testable against real-shaped sample lines.
 *
 * The well-known gotcha this exists to get right: `/proc/<pid>/stat`'s
 * format is `pid (comm) state ...`, space-separated -- but `comm` (the
 * command name, field 2) is wrapped in its OWN parens and can itself
 * contain spaces AND parens (a process can rename itself via
 * `prctl(PR_SET_NAME, ...)` to something like `some (weird) prog`).
 * Naively `.split(' ')`-ing the whole line and indexing into it would put
 * the wrong value in the "state" slot whenever `comm` contains a space.
 * The kernel's own `/proc/<pid>/stat` documentation notes exactly this and
 * recommends parsing past the LAST `)` in the line before splitting the
 * remaining fields on whitespace -- since `comm` is truncated to 16 bytes
 * and pid is numeric-only, the LAST `)` is guaranteed to be the closing
 * paren of the comm field, not a paren occurring inside it. Everything
 * after that last `)` is `state pid ppid ...` starting fresh, unambiguous,
 * whitespace-separated fields -- so `state` is simply the first token
 * after it.
 *
 * Returns '' (never throws) if the line doesn't have the expected shape at
 * all (e.g. no `)` found) -- getZombieCount()'s `=== 'Z'` comparison
 * treats that the same as "not a zombie", which is the only safe default
 * for malformed/unexpected input here.
 */
export function parseProcStatState(statLine: string): string {
  const trimmed = statLine.trim();
  const lastParen = trimmed.lastIndexOf(')');
  if (lastParen === -1) return '';
  const afterComm = trimmed.slice(lastParen + 1).trim();
  const fields = afterComm.split(/\s+/);
  return fields[0] ?? '';
}

// ---- runtime directory (Task 7) ----
// A tmpfs directory this app controls -- unlike /tmp, only root and members
// of the `audio` group can read/write inside it (mode 0770, group audio).
// /run is wiped on every reboot, so this directory (and the FIFOs inside
// it) must be recreated after every boot: the radio unit's ExecStartPre
// below does that for the radio path, and writeMpdOutput()'s
// ensureRuntimeDir() call does it for the mpd path (see that function's
// docstring, and the Task 7 report, for the full reasoning).
const RUNTIME_DIR = '/run/snapcast-manager';

// ---- path helpers (exported for route use) ----
export function getFifoPath(name: string): string {
  return `${RUNTIME_DIR}/snapfifo_${underscoreSlug(name)}`;
}

/**
 * The FIFO path formula THIS APP USED PRIOR TO TASK 7 -- `/tmp/snapfifo_
 * <slug>`, world-writable directory, `mkfifo -m 666`. Deliberately
 * reimplemented here (not derived from the now-changed `getFifoPath()`)
 * so the migration logic in `migrateFifoPaths()` below has a stable,
 * independent way to compute "where would this pipe's FIFO have lived
 * before this upgrade" regardless of any future change to
 * `getFifoPath()` itself. Only ever used for OLD-path detection during
 * migration -- never for creating new FIFOs.
 */
function getOldFifoPath(name: string): string {
  return `/tmp/snapfifo_${underscoreSlug(name)}`;
}

export function getSystemdServiceName(name: string): string {
  return `snapcast-radio-${hyphenSlug(name)}`;
}

function getServiceFilePath(name: string): string {
  return `/etc/systemd/system/${getSystemdServiceName(name)}.service`;
}

/**
 * `getSystemdServiceName()` deliberately returns the BARE unit name (no
 * `.service` suffix) -- that's a public, exported function whose return
 * value is also used as-is in the API response's `serviceName` field (see
 * routes/pipeSources.ts), so its contract can't change here. But
 * `platform/systemd.ts`'s `assertValidUnitName()`/`control()`/
 * `activeState()`/`logs()` all require a full unit name WITH a valid
 * suffix. This appends it for every internal call site that talks to the
 * platform layer, so the bare/full distinction stays in exactly one place.
 */
function toUnit(pipeName: string): string {
  return `${getSystemdServiceName(pipeName)}.service`;
}

// The mpd unit's base name never comes from user input -- it's a fixed
// literal (per Task 6 brief §2: "For mpd, the unit name is a fixed literal
// -- no user input involved"). systemd unit names require a suffix (see
// platform/systemd.ts's assertValidUnitName), so this is 'mpd.service'
// rather than the bare 'mpd' the old shell commands used (systemctl/
// journalctl treat both identically -- `mpd` is shorthand for `mpd.service`).
const MPD_UNIT = 'mpd.service';

/**
 * Removes a systemd unit file this application (or something it just
 * discovered) owns, given the unit's BARE base name (no `.service` suffix
 * -- the same convention `getSystemdServiceName()` and
 * `ExistingService.name` use). Always re-validates the resulting unit name
 * before touching the filesystem (defense in depth -- see
 * platform/systemd.ts's header on why syntax validation alone is not an
 * authorization decision) and always builds the destination path itself
 * from `/etc/systemd/system/<unit>` rather than accepting a path from any
 * caller.
 */
async function removeServiceFile(unitBaseName: string): Promise<void> {
  const unit = `${unitBaseName}.service`;
  assertValidUnitName(unit);
  const filePath = `/etc/systemd/system/${unit}`;
  if (needsSudo()) {
    await run('sudo', ['rm', '-f', filePath]);
  } else {
    await run('rm', ['-f', filePath]);
  }
}

// ---- snapserver source URI ----
function buildSourceUri(pipe: PipeSource): string {
  const fifo = getFifoPath(pipe.name);
  const encodedName = encodeURIComponent(pipe.name);
  return `pipe://${fifo}?name=${encodedName}&codec=pcm&sampleformat=48000:16:2&idle_threshold=${pipe.idleThreshold}&send_silence=true&mode=create`;
}

// ---- radio: systemd service file ----
/**
 * `ffmpeg` parses remote, untrusted streams, so the unit runs as an
 * unprivileged account. Only `ExecStartPre` keeps root through systemd's `+`
 * prefix: a radio unit can start before `snapmanager.service` recreates
 * `/run/snapcast-manager` after a reboot. That line is generated from the
 * slugged pipe name and never contains user-supplied text.
 *
 * The FIFO stays group `audio`, mode 660, so `snapaudio` writes it and
 * snapserver reads it. The chmod covers a FIFO snapserver created first
 * (`mode=create` makes it 0644), which a root ffmpeg could write but
 * `snapaudio` cannot.
 */
export function buildRadioServiceContent(pipe: PipeSource): string {
  // The URL is embedded in a shell ExecStart line run as root by systemd.
  // Routes validate it, but never trust stored data blindly (defense in depth).
  if (/["'`$\\;\n\r\s]/.test(pipe.url)) {
    throw new PipeSourceInputError(`Stream URL for "${pipe.name}" contains unsafe characters`);
  }
  const fifo = getFifoPath(pipe.name);
  const flags = [
    pipe.reconnect ? '-reconnect 1' : '',
    pipe.reconnectStreamed ? '-reconnect_streamed 1' : '',
    pipe.reconnectAtEof ? '-reconnect_at_eof 1' : '',
    `-reconnect_delay_max ${pipe.reconnectDelayMax}`,
  ].filter(Boolean).join(' ');

  return `[Unit]
Description=Radio Stream: ${unitText(pipe.name)}
After=network-online.target
Wants=network-online.target
StartLimitIntervalSec=60
StartLimitBurst=10

[Service]
Type=simple
User=${UNPRIVILEGED_USER}
Group=${UNPRIVILEGED_GROUP}
Restart=always
RestartSec=5
ExecStartPre=+/bin/bash -c 'mkdir -p -m 0770 ${RUNTIME_DIR} && chgrp audio ${RUNTIME_DIR} 2>/dev/null || true; test -p ${fifo} || mkfifo -m 660 ${fifo}; chgrp audio ${fifo} 2>/dev/null || true; chmod 660 ${fifo} 2>/dev/null || true'
ExecStart=/bin/bash -o pipefail -c '/usr/bin/ffmpeg -hide_banner ${flags} -i "${escapeSpecifiers(pipe.url)}" -f s16le -ar 48000 -ac 2 - | cat > ${fifo}'
StandardOutput=null
StandardError=journal

[Install]
WantedBy=multi-user.target
`;
}

// ---- Task 14: harden PUT /:id/config for radio-type pipes ----

/**
 * The only three top-level sections a systemd `.service` unit legitimately
 * needs for this app -- confirmed against `buildRadioServiceContent()`
 * above, which produces exactly these three and nothing else. The raw
 * config editor (`setConfigContent()` below) lets an admin freely edit
 * DIRECTIVES within these sections (ExecStart=, User=, Restart=, ...) --
 * this allowlist is only about section STRUCTURE, closing off smuggling in
 * an unrelated systemd unit-type section (`[Timer]`, `[Socket]`, `[Path]`,
 * `[Mount]`, ...) that has no legitimate purpose in a `.service` file this
 * app manages.
 */
const ALLOWED_RADIO_UNIT_SECTIONS = new Set(['Unit', 'Service', 'Install']);

/**
 * Rejects any top-level `[SectionName]` header other than `[Unit]`,
 * `[Service]`, or `[Install]`. Directive values are checked separately by
 * `assertProtectedDirectivesUnchanged()`.
 * Runs BEFORE `verifyRadioServiceContent()` in `setConfigContent()` below:
 * a cheap, synchronous structural check is a reasonable thing to reject on
 * before paying for a `systemd-analyze` spawn, though nothing here depends
 * on that ordering -- `systemd-analyze verify` would independently reject
 * many (not all -- an otherwise well-formed `[Timer]` section could parse
 * fine on its own) of the same inputs.
 */
function assertAllowedRadioUnitSections(content: string): void {
  for (const line of content.split(/\r?\n/)) {
    const match = line.match(/^\[([^\]]+)\]/);
    if (match && !ALLOWED_RADIO_UNIT_SECTIONS.has(match[1]!)) {
      throw new Error(
        `Unexpected unit-file section "[${match[1]}]" -- a radio pipe's .service file may only contain ` +
        '[Unit], [Service], and [Install] sections',
      );
    }
  }
}

/**
 * Validates candidate radio `.service` content via `systemd-analyze verify`
 * on a private, unpredictable temp file (never a fixed/predictable path --
 * same `fs.mkdtemp` discipline as `platform/files.ts`'s
 * `installPrivilegedFile()`) before `setConfigContent()` installs it for
 * real. Three distinct outcomes, deliberately NOT conflated (this
 * distinction is the whole point of this function -- see Task 5's
 * `isInstalled()` bug this codebase has documented history of getting
 * wrong, and `platform/apt.ts`'s `isInstalled()` for the canonical
 * "exitCode === null means the tool itself never ran" pattern this
 * mirrors):
 *
 *  1. `run()` resolves (exit 0) -- content is valid. Return normally.
 *  2. `run()` rejects with an `ExecError` whose `exitCode !== null` --
 *     `systemd-analyze` actually ran and found a real problem. This is
 *     INVALID content: throw, surfacing the verifier's actual stdout/stderr
 *     in the error message (the one place in this app where echoing raw
 *     command output back to the API response is correct and desired --
 *     it's the admin's own submitted content being validated, not a
 *     secret). The caller (`setConfigContent()`) must not install the file
 *     or restart the service when this throws.
 *  3. `run()` rejects with an `ExecError` whose `exitCode === null` (a
 *     spawn failure -- `systemd-analyze` missing from PATH, ENOENT, or
 *     similar) -- the verifier TOOL itself could not run, which is not the
 *     same claim as "the content is invalid". This app targets
 *     systemd-based Debian/RPi hosts where `systemd-analyze` is always
 *     present in production; a dev/CI environment without it degrades
 *     gracefully (matches `watchdog.ts`'s macOS `lsof` fallback pattern):
 *     log a clear warning and let the caller proceed unverified rather than
 *     blocking every edit because this one environment lacks the tool.
 *     A non-`ExecError` throw (e.g. a synchronous argument-validation throw
 *     inside `run()` itself) is treated the same as case 3 here -- it is
 *     not evidence the submitted content is invalid either, so it also
 *     degrades to a warning rather than blocking the edit.
 */
async function verifyRadioServiceContent(content: string): Promise<void> {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'snapmanager-verify-'));
  try {
    const tmpFile = path.join(tmpDir, 'candidate.service');
    await fs.writeFile(tmpFile, content, 'utf-8');

    try {
      await run('systemd-analyze', ['verify', tmpFile]);
      // Exit 0 -- valid. Fall through and return normally.
    } catch (err) {
      if (err instanceof ExecError && err.exitCode !== null) {
        const output = [err.stdout, err.stderr].filter(s => s && s.trim().length > 0).join('\n').trim();
        throw new Error(
          `systemd-analyze verify rejected this unit file -- not installed:\n${output || '(no output captured)'}`,
        );
      }
      // exitCode === null (spawn failure), or a non-ExecError throw: the
      // verifier tool itself couldn't run. Graceful degradation -- warn,
      // don't block the edit, and don't claim the content is invalid.
      log.warn(
        { err },
        'systemd-analyze is not available on this system -- skipping unit-file verification for this edit and proceeding unverified.',
      );
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}

// ---- MPD: extract single audio_output block ----
function extractMpdOutputBlock(content: string, fifoPath: string): string {
  const lines = content.split('\n');
  let inBlock = false;
  let blockContainsFifo = false;
  let blockLines: string[] = [];

  for (const line of lines) {
    if (!inBlock) {
      if (/^\s*audio_output\s*\{/.test(line)) {
        inBlock = true;
        blockLines = [line];
        blockContainsFifo = false;
      }
    } else {
      blockLines.push(line);
      if (mentionsPath(line, fifoPath)) blockContainsFifo = true;
      if (/^\s*\}/.test(line)) {
        inBlock = false;
        if (blockContainsFifo) return blockLines.join('\n');
        blockLines = [];
      }
    }
  }
  return '';
}

// ---- MPD: audio_output block management ----
// Exported (Task 60) so services/backup.ts can reuse this exact
// primary-path-plus-fallback list as mpd's backup sources instead of
// hardcoding a second, potentially-drifting literal -- same reuse
// precedent as services/snapshot.ts's SNAPSHOTS_DIR (Task 57).
export const MPD_CONF_PATHS = ['/etc/mpd.conf', '/var/lib/mpd/mpd.conf'];

async function findMpdConf(): Promise<string | null> {
  for (const p of MPD_CONF_PATHS) {
    try { await fs.access(p); return p; } catch {}
  }
  return null;
}

/**
 * Best-effort `mkdir` for the MPD path. Group ownership comes from
 * `RuntimeDirectory=` in `snapmanager.service`, so no `chgrp` is needed here.
 * A real failure surfaces later as MPD's own `mkfifo` error.
 */
async function ensureRuntimeDir(): Promise<void> {
  const sudo = needsSudo();
  try {
    if (sudo) {
      await run('sudo', ['mkdir', '-p', '-m', '0770', RUNTIME_DIR]);
    } else {
      await run('mkdir', ['-p', '-m', '0770', RUNTIME_DIR]);
    }
  } catch (err) {
    log.warn({ err }, `Could not create ${RUNTIME_DIR}`);
  }
}

function buildMpdAudioOutputBlock(name: string, fifoPath: string): string {
  return `
audio_output {
\ttype\t\t"fifo"
\tname\t\t"${name.replace(/["\\]/g, '\\$&')}"
\tpath\t\t"${fifoPath}"
\tformat\t\t"48000:16:2"
\tmixer_type\t"null"
}`;
}

function removeMpdOutputBlock(content: string, fifoPath: string): string {
  const lines = content.split('\n');
  const result: string[] = [];
  let inBlock = false;
  let blockContainsFifo = false;
  let blockLines: string[] = [];

  for (const line of lines) {
    if (!inBlock) {
      if (/^\s*audio_output\s*\{/.test(line)) {
        inBlock = true;
        blockLines = [line];
        blockContainsFifo = false;
      } else {
        result.push(line);
      }
    } else {
      blockLines.push(line);
      if (mentionsPath(line, fifoPath)) blockContainsFifo = true;
      if (/^\s*\}/.test(line)) {
        inBlock = false;
        if (!blockContainsFifo) result.push(...blockLines);
        blockLines = [];
      }
    }
  }

  return result.join('\n');
}

// ---- service class ----
export class PipeSourceService {
  private rowToModel(row: any): PipeSource {
    return {
      id: row.id,
      name: row.name,
      type: (row.type || 'radio') as PipeSourceType,
      url: row.url,
      reconnect: !!row.reconnect,
      reconnectStreamed: !!row.reconnect_streamed,
      reconnectAtEof: !!row.reconnect_at_eof,
      reconnectDelayMax: row.reconnect_delay_max,
      idleThreshold: row.idle_threshold,
      enabled: !!row.enabled,
      createdAt: row.created_at,
    };
  }

  list(): PipeSource[] {
    const rows = db.prepare('SELECT * FROM radio_pipe_streams ORDER BY created_at ASC').all() as any[];
    return rows.map(r => this.rowToModel(r));
  }

  getById(id: string): PipeSource | null {
    const row = db.prepare('SELECT * FROM radio_pipe_streams WHERE id = ?').get(id) as any;
    return row ? this.rowToModel(row) : null;
  }

  /**
   * Task 26, Part 3: rejects `name` BEFORE any DB row is inserted or any
   * privileged file/systemd call is made (same "reject with zero side
   * effects" discipline `adopt()`'s existingServiceName check already
   * follows) if either:
   *   1. its slug would be empty (zero alphanumeric characters -- would
   *      produce an ambiguous/broken FIFO path or systemd unit name), or
   *   2. it collides, after slugging, with any EXISTING pipe source's name
   *      (e.g. "My Radio" vs "my-radio" -- different raw strings, same
   *      slug, so they'd fight over the same FIFO path / unit file).
   *
   * Deliberately does NOT auto-rename or otherwise mutate anything -- per
   * the Task 26 brief, that's a judgment call left to the operator. Called
   * from create()/adopt() (the brief's explicit scope: "at creation time")
   * with no `excludeId`, and from update() (Task 26 review fix -- see
   * below) with `excludeId` set to the row being renamed, so a rename is
   * checked against every OTHER pipe source without ever colliding with
   * its own current name/slug.
   *
   * `excludeId` is what makes this safe to call unconditionally from
   * update() on every edit (including ones that don't touch `name` at
   * all, and true no-op "renames" that resubmit the pipe's own current
   * name): the row being updated is skipped from the collision scan, so it
   * can never be reported as colliding with itself.
   */
  private assertNoSlugCollision(name: string, excludeId?: string): void {
    if (hasEmptySlug(name)) {
      throw new PipeSourceInputError(
        `Pipe source name "${name}" has no alphanumeric characters -- it would produce an empty/ambiguous ` +
        'FIFO path and systemd unit name. Choose a name with at least one letter or digit.',
      );
    }
    const conflict = this.list().find(p => p.id !== excludeId && slugsCollide(p.name, name));
    if (conflict) {
      throw new PipeSourceInputError(
        `A pipe source with a conflicting name already exists: "${name}" and existing pipe source ` +
        `"${conflict.name}" (id=${conflict.id}) both slug to the same FIFO path / systemd unit name. ` +
        'Choose a name that differs by more than case or punctuation.',
      );
    }
  }

  /**
   * Task 26, Part 3: startup-time detection net for slug collisions among
   * pipe sources that ALREADY EXISTED before this task's create()/adopt()
   * validation shipped (so they were never checked against each other).
   * Mirrors migrateFifoPaths()'s startup-scan pattern/style (see that
   * method's docstring above) but is detection-only: per the brief,
   * auto-renaming a user's existing pipe source is a judgment call that
   * stays with the operator, so this only logs a clear, actionable warning
   * identifying every colliding group -- it never touches the DB or any
   * file, and this does not need to block startup. Like
   * migrateFifoPaths(), this method itself never throws.
   */
  async scanForSlugCollisions(): Promise<void> {
    try {
      const pipes = this.list();
      const groups = new Map<string, PipeSource[]>();
      for (const pipe of pipes) {
        const slug = underscoreSlug(pipe.name);
        const group = groups.get(slug);
        if (group) {
          group.push(pipe);
        } else {
          groups.set(slug, [pipe]);
        }
      }

      for (const [slug, group] of groups) {
        if (group.length < 2) continue;
        const names = group.map(p => `"${p.name}" (id=${p.id})`).join(', ');
        log.warn(
          `SLUG COLLISION DETECTED: ${group.length} pipe sources share the slug "${slug}" -- ` +
          `${names}. They will fight over the same FIFO path (/run/snapcast-manager/snapfifo_${slug}) and/or ` +
          `systemd unit (snapcast-radio-${slug.replace(/_/g, '-')}.service). This install predates ` +
          'slug-collision validation and was NOT auto-corrected -- rename all but one of these pipe sources ' +
          '(PUT /api/pipe-sources/:id) to resolve.',
        );
      }
    } catch (err) {
      log.error({ err }, 'Slug-collision scan failed unexpectedly');
    }
  }

  /**
   * Moves radio units this app generated off root. Runs at every startup and
   * is idempotent. Custom units are logged and left alone, so an admin's edits
   * are never replaced without being asked. Never throws.
   */
  async migrateRadioUnitsToUnprivileged(): Promise<void> {
    const pipes = this.list().filter(pipe => pipe.type === 'radio');
    if (pipes.length === 0) return;
    if (!(await unprivilegedUserExists())) {
      log.warn('User snapaudio does not exist; radio units keep running as root until install.sh is re-run');
      return;
    }
    for (const pipe of pipes) {
      try {
        await this.migrateOneRadioUnit(pipe);
      } catch (err) {
        log.error({ err }, `Could not move radio unit for "${pipe.name}" off root`);
      }
    }
  }

  private async migrateOneRadioUnit(pipe: PipeSource): Promise<void> {
    let onDisk: string;
    try {
      onDisk = await readTextFile(getServiceFilePath(pipe.name));
    } catch {
      return;
    }
    if (directiveValues(onDisk, 'User').length > 0) return;

    // Units written before `%` was escaped hold the URL as typed.
    const execStart = (unit: string) => JSON.stringify(directiveValues(unit, 'ExecStart')).replace(/%%/g, '%');
    const current = execStart(onDisk);
    const generated = execStart(buildRadioServiceContent(pipe));
    if (current !== generated) {
      log.warn(`Radio unit for "${pipe.name}" has a custom ExecStart and still runs as root. Set User= manually.`);
      return;
    }
    await this.regenerateService(pipe.id);
  }

  async create(data: Omit<PipeSource, 'id' | 'createdAt'>): Promise<PipeSource> {
    this.assertNoSlugCollision(data.name);

    const id = randomUUID();
    db.prepare(`
      INSERT INTO radio_pipe_streams (id, name, type, url, reconnect, reconnect_streamed, reconnect_at_eof, reconnect_delay_max, idle_threshold, enabled)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id, data.name, data.type, data.url,
      data.reconnect ? 1 : 0, data.reconnectStreamed ? 1 : 0, data.reconnectAtEof ? 1 : 0,
      data.reconnectDelayMax, data.idleThreshold, data.enabled ? 1 : 0
    );

    const pipe = this.getById(id)!;
    try {
      await configService.addStreamSource(buildSourceUri(pipe));

      if (pipe.type === 'radio') {
        await this.writeRadioServiceFile(pipe);
        await daemonReload();
        if (pipe.enabled) {
          const unit = toUnit(pipe.name);
          assertValidUnitName(unit);
          await systemdControl(unit, 'enable').catch(() => {});
          await systemdControl(unit, 'start').catch(() => {});
        }
      } else {
        await this.writeMpdOutput(pipe.name, getFifoPath(pipe.name));
        await systemdControl(MPD_UNIT, 'restart').catch(() => {});
      }
    } catch (err) {
      // A half-created source (MPD not installed, say) would keep its name
      // taken, so a second attempt would fail on a conflict.
      await this.delete(id).catch(cleanupErr => {
        log.error({ err: cleanupErr }, `Could not undo the failed creation of pipe "${pipe.name}"`);
      });
      throw err;
    }

    return pipe;
  }

  async update(id: string, data: Partial<Omit<PipeSource, 'id' | 'createdAt'>>): Promise<PipeSource> {
    const existing = this.getById(id);
    if (!existing) throw new Error(`Pipe source ${id} not found`);

    const oldName = existing.name;
    const updated: PipeSource = { ...existing, ...data };

    // Task 26 review fix: reject a rename whose new slug collides with a
    // DIFFERENT existing pipe source BEFORE any write happens -- previously
    // only create()/adopt() called assertNoSlugCollision(), so renaming pipe
    // A to a name that slugs the same as pipe B's would sail straight
    // through to writeRadioServiceFile(updated) below, which silently
    // overwrote B's live systemd unit file (both resolve to the same
    // getServiceFilePath() path derived purely from the slug). excludeId
    // skips the row being updated so a no-op rename (or any edit that
    // doesn't touch `name`) is never rejected against its own current name.
    this.assertNoSlugCollision(updated.name, id);
    if (updated.type === 'radio') {
      if (!updated.url) throw new PipeSourceInputError('url is required for radio sources');
      buildRadioServiceContent(updated); // throws on an unusable URL, before any write
    }

    db.prepare(`
      UPDATE radio_pipe_streams
      SET name=?, type=?, url=?, reconnect=?, reconnect_streamed=?, reconnect_at_eof=?, reconnect_delay_max=?, idle_threshold=?, enabled=?
      WHERE id=?
    `).run(
      updated.name, updated.type, updated.url,
      updated.reconnect ? 1 : 0, updated.reconnectStreamed ? 1 : 0, updated.reconnectAtEof ? 1 : 0,
      updated.reconnectDelayMax, updated.idleThreshold, updated.enabled ? 1 : 0,
      id
    );

    const oldFifo = getFifoPath(oldName);
    await configService.removeStreamSourceByFifo(oldFifo);

    if (existing.type === 'radio') {
      const oldBareUnit = getSystemdServiceName(oldName);
      const oldUnit = toUnit(oldName);
      assertValidUnitName(oldUnit);
      await systemdControl(oldUnit, 'stop').catch(() => {});
      if (oldName !== updated.name || updated.type !== 'radio') {
        await systemdControl(oldUnit, 'disable').catch(() => {});
        await removeServiceFile(oldBareUnit).catch(() => {});
        await daemonReload();
      }
    } else {
      await this.removeMpdOutput(oldFifo);
      if (updated.type !== 'mpd') await systemdControl(MPD_UNIT, 'restart').catch(() => {});
    }

    await configService.addStreamSource(buildSourceUri(updated));

    if (updated.type === 'radio') {
      await this.writeRadioServiceFile(updated);
      await daemonReload();
      const newUnit = toUnit(updated.name);
      assertValidUnitName(newUnit);
      if (updated.enabled) {
        await systemdControl(newUnit, 'enable').catch(() => {});
        await systemdControl(newUnit, 'restart').catch(() => {});
      } else {
        await systemdControl(newUnit, 'disable').catch(() => {});
      }
    } else {
      await this.writeMpdOutput(updated.name, getFifoPath(updated.name));
      await systemdControl(MPD_UNIT, 'restart').catch(() => {});
    }

    return updated;
  }

  async delete(id: string): Promise<void> {
    const pipe = this.getById(id);
    if (!pipe) return;

    if (pipe.type === 'radio') {
      const bareUnit = getSystemdServiceName(pipe.name);
      const unit = toUnit(pipe.name);
      assertValidUnitName(unit);
      await systemdControl(unit, 'stop').catch(() => {});
      await systemdControl(unit, 'disable').catch(() => {});
      await removeServiceFile(bareUnit).catch(() => {});
      await daemonReload();
    } else {
      await this.removeMpdOutput(getFifoPath(pipe.name));
      await systemdControl(MPD_UNIT, 'restart').catch(() => {});
    }

    await configService.removeStreamSourceByFifo(getFifoPath(pipe.name));
    db.prepare('DELETE FROM radio_pipe_streams WHERE id = ?').run(id);
    db.prepare('DELETE FROM pipe_source_config_backup WHERE pipe_id = ?').run(id);
  }

  async control(id: string, action: 'start' | 'stop' | 'restart' | 'enable' | 'disable'): Promise<void> {
    const pipe = this.getById(id);
    if (!pipe) throw new Error(`Pipe source ${id} not found`);
    if (pipe.type === 'radio') {
      const unit = toUnit(pipe.name);
      assertValidUnitName(unit);
      await systemdControl(unit, action);
    } else {
      if (action === 'enable' || action === 'disable') return;
      await systemdControl(MPD_UNIT, action);
    }
  }

  async regenerateService(id: string): Promise<void> {
    const pipe = this.getById(id);
    if (!pipe) throw new Error(`Pipe source ${id} not found`);

    if (pipe.type === 'radio') {
      await this.writeRadioServiceFile(pipe);
      await daemonReload();
      const unit = toUnit(pipe.name);
      assertValidUnitName(unit);
      if (pipe.enabled) {
        await systemdControl(unit, 'enable').catch(() => {});
        await systemdControl(unit, 'restart').catch(() => {});
      } else {
        await systemdControl(unit, 'disable').catch(() => {});
      }
      return;
    }

    await this.writeMpdOutput(pipe.name, getFifoPath(pipe.name));
    await systemdControl(MPD_UNIT, 'restart').catch(() => {});
  }

  /**
   * Task 7: automatic, idempotent migration off the old `/tmp/snapfifo_
   * <slug>` FIFO path onto the new `/run/snapcast-manager/snapfifo_<slug>`
   * one, for every existing pipe source in the DB. Called once from
   * index.ts at server startup, but safe to run on every single boot --
   * see `migrateOnePipeFifoPath()`'s detection logic below for why.
   *
   * Design: this function itself NEVER throws. Each pipe's migration is
   * independently wrapped in try/catch; a failure migrating one pipe
   * (a malformed unit file, a permissions error, `mpd.conf` missing, a
   * transient systemctl failure, ...) is logged loudly and then the loop
   * moves on to the next pipe -- it never stops the others and never
   * propagates out of this function. index.ts's call site additionally
   * wraps the whole call in its own try/catch as defense in depth (in case
   * of a bug here that isn't a per-pipe error), but that outer catch is
   * not this function's primary safety mechanism -- the per-pipe try/catch
   * below is.
   */
  async migrateFifoPaths(): Promise<void> {
    const pipes = this.list();
    for (const pipe of pipes) {
      try {
        await this.migrateOnePipeFifoPath(pipe);
      } catch (err) {
        log.error(
          { err },
          `FIFO migration FAILED for pipe "${pipe.name}" (${pipe.type}, id=${pipe.id}) -- ` +
          'leaving it on its current path; will retry on next server startup.',
        );
      }
    }
  }

  /**
   * Detection: does this pipe's ACTUAL on-disk config (the radio unit
   * file, or `mpd.conf`) still reference the OLD `/tmp/snapfifo_<slug>`
   * path? If not -- a fresh install that only ever knew the new path, or a
   * pipe already migrated on a previous boot -- this returns immediately
   * without touching anything, which is what makes `migrateFifoPaths()`
   * idempotent and safe to run on every server startup. A missing file
   * (ENOENT from `readTextFile()`, or no `mpd.conf` found at all) is
   * treated the same as "old path not found" -- there is nothing to
   * migrate if the config this app manages doesn't exist yet.
   */
  private async migrateOnePipeFifoPath(pipe: PipeSource): Promise<void> {
    const oldFifo = getOldFifoPath(pipe.name);
    const newFifo = getFifoPath(pipe.name);

    let stillOnOldPath: boolean;
    if (pipe.type === 'radio') {
      try {
        const content = await readTextFile(getServiceFilePath(pipe.name));
        stillOnOldPath = mentionsPath(content, oldFifo);
      } catch {
        stillOnOldPath = false;
      }
    } else {
      const confPath = await findMpdConf();
      if (!confPath) {
        stillOnOldPath = false;
      } else {
        try {
          const content = await readTextFile(confPath);
          stillOnOldPath = mentionsPath(content, oldFifo);
        } catch {
          stillOnOldPath = false;
        }
      }
    }

    if (!stillOnOldPath) return;

    log.info(
      `Migrating pipe "${pipe.name}" (${pipe.type}) FIFO from the old path ${oldFifo} ` +
      `to the new path ${newFifo}...`,
    );

    if (pipe.type === 'radio') {
      // configService.addStreamSource() below builds the URI via
      // buildSourceUri(pipe), which calls getFifoPath() internally --
      // already the NEW path -- so it does not need oldFifo/newFifo passed
      // explicitly.
      await configService.removeStreamSourceByFifo(oldFifo);
      await configService.addStreamSource(buildSourceUri(pipe));
      // regenerateService() rewrites the unit file using the current
      // (new) getFifoPath() and restarts/enables per pipe.enabled.
      await this.regenerateService(pipe.id);
    } else {
      // Order matters for idempotent convergence under a mid-migration
      // failure (Task 7 critical review finding): write the NEW
      // audio_output block first, remove the OLD one second.
      //
      // writeMpdOutput(pipe.name, newFifo) internally calls
      // removeMpdOutputBlock(content, newFifo) before inserting -- i.e. it
      // only strips a pre-existing block matching newFifo (there isn't one
      // yet), never one matching oldFifo. So this call is safe to run
      // while oldFifo's block is still present: it leaves that block
      // completely untouched and appends the new one alongside it.
      //
      // If writeMpdOutput() throws (mpd.conf missing, permission error,
      // disk full, ...), nothing has changed yet -- oldFifo's block is
      // still there, so this function's own detection
      // (`content.includes(oldFifo)`) correctly reports "still needs
      // migration" on the next boot and the per-pipe try/catch in
      // migrateFifoPaths() lets other pipes continue.
      //
      // If writeMpdOutput() succeeds but the subsequent removeMpdOutput()
      // throws, mpd.conf is left with BOTH blocks present -- redundant
      // (MPD may briefly have two fifo outputs for this pipe) but not
      // silently broken: detection still sees oldFifo referenced and will
      // retry the removal on the next boot, eventually converging to just
      // the new block. This is the opposite of the old order, which could
      // leave mpd.conf with NEITHER block (the old one removed, the new
      // one never written) and have detection wrongly conclude "already
      // migrated" forever.
      await this.writeMpdOutput(pipe.name, newFifo);
      await this.removeMpdOutput(oldFifo);
      await systemdControl(MPD_UNIT, 'restart').catch(() => {});
    }

    log.info(`Migration complete for pipe "${pipe.name}": now using ${newFifo}`);
  }

  async getStatus(id: string): Promise<string> {
    const pipe = this.getById(id);
    if (!pipe) return 'unknown';
    const unit = pipe.type === 'radio' ? toUnit(pipe.name) : MPD_UNIT;
    assertValidUnitName(unit);
    return activeState(unit);
  }

  async getLogs(id: string, lines = 100): Promise<string> {
    const pipe = this.getById(id);
    if (!pipe) throw new Error(`Pipe source ${id} not found`);
    const unit = pipe.type === 'radio' ? toUnit(pipe.name) : MPD_UNIT;
    assertValidUnitName(unit);
    return systemdLogs(unit, lines);
  }

  async getAllStatuses(): Promise<Record<string, string>> {
    const pipes = this.list();
    const results: Record<string, string> = {};
    await Promise.all(pipes.map(async p => {
      results[p.id] = await this.getStatus(p.id);
    }));
    return results;
  }

  /**
   * Counts zombie processes via real `/proc/<pid>/stat` process-state
   * parsing (Task 26, Part 2 -- Stage 3, item 3.9). The PREVIOUS
   * implementation (Task 6's shell-pipe migration; see git history) counted
   * `ps aux` lines containing the literal string "defunct" -- a false
   * positive for any process whose COMMAND LINE happens to contain that
   * word, not just actual zombies (state `Z`). `/proc/<pid>/stat`'s third
   * whitespace-separated field is the kernel's own authoritative process
   * state, so this reads that directly instead of pattern-matching `ps`
   * output.
   *
   * Every PID currently under /proc is read independently and any single
   * failure (most commonly ENOENT -- a process exits between `readdir()`
   * and this file's `readFile()`, an inherent TOCTOU race scanning /proc)
   * is skipped rather than failing the whole count -- see the loop below.
   */
  async getZombieCount(): Promise<number> {
    // /proc only exists on Linux -- same live-environment fallback
    // convention watchdog.ts's getStats() uses for its `process.platform
    // === 'darwin'` branch: gracefully degrade to a default (0) rather
    // than throwing on a platform where this feature has no meaning.
    if (process.platform !== 'linux') return 0;

    let entries: string[];
    try {
      entries = await fs.readdir('/proc');
    } catch {
      return 0;
    }

    let zombies = 0;
    for (const entry of entries) {
      if (!/^\d+$/.test(entry)) continue; // only numeric entries are PIDs
      try {
        const stat = await fs.readFile(`/proc/${entry}/stat`, 'utf-8');
        if (parseProcStatState(stat) === 'Z') zombies++;
      } catch {
        // Most commonly ENOENT (the process exited between readdir() and
        // this readFile() -- ordinary TOCTOU race scanning /proc) but any
        // other per-PID failure (e.g. a permission error) is likewise not
        // this whole count's problem: skip just this PID and keep going.
      }
    }
    return zombies;
  }

  async discover(): Promise<DiscoveredPipe[]> {
    const config = await configService.readServerConfigParsed();
    const sources = config.stream?.source;
    if (!sources) return [];

    const sourceList = Array.isArray(sources) ? (sources as string[]) : [String(sources)];
    const managedFifos = new Set(this.list().map(p => getFifoPath(p.name)));
    const mpdFifos = await this.getMpdFifoPaths();
    const discovered: DiscoveredPipe[] = [];

    for (const src of sourceList) {
      if (!src.startsWith('pipe://')) continue;

      const withoutScheme = src.substring('pipe://'.length);
      const qIdx = withoutScheme.indexOf('?');
      const fifoPath = qIdx === -1 ? withoutScheme : withoutScheme.substring(0, qIdx);

      if (managedFifos.has(fifoPath)) continue;

      const nameMatch = src.match(/[?&]name=([^&]+)/);
      const name = nameMatch ? safeDecodeURIComponent(nameMatch[1]) : path.basename(fifoPath);

      const idleMatch = src.match(/[?&]idle_threshold=(\d+)/);
      const idleThreshold = idleMatch ? parseInt(idleMatch[1]) : 15000;

      const detectedType: PipeSourceType = mpdFifos.has(fifoPath) ? 'mpd' : 'radio';
      const existingService = detectedType === 'radio'
        ? await this.findServiceForFifo(fifoPath).catch(() => null)
        : null;

      discovered.push({ name, fifoPath, sourceUri: src, idleThreshold, detectedType, existingService });
    }

    return discovered;
  }

  private async getMpdFifoPaths(): Promise<Set<string>> {
    const result = new Set<string>();
    try {
      const confPath = await findMpdConf();
      if (!confPath) return result;
      const content = await fs.readFile(confPath, 'utf-8');
      const lines = content.split('\n');
      let inBlock = false;
      let isFifoBlock = false;
      let currentPath = '';
      for (const line of lines) {
        if (/^\s*audio_output\s*\{/.test(line)) {
          inBlock = true; isFifoBlock = false; currentPath = '';
        } else if (inBlock) {
          if (/type\s+"fifo"/.test(line)) isFifoBlock = true;
          const pathMatch = line.match(/path\s+"([^"]+)"/);
          if (pathMatch) currentPath = pathMatch[1]!;
          if (/^\s*\}/.test(line)) {
            if (isFifoBlock && currentPath) result.add(currentPath);
            inBlock = false;
          }
        }
      }
    } catch {}
    return result;
  }

  /**
   * Scans /etc/systemd/system/ for a unit file referencing `fifoPath`.
   * `grep -rl` exits 1 when it finds no matching files -- that is the
   * normal "nothing found" outcome, not a real execution failure, so it's
   * caught and treated as an empty result the same way
   * platform/systemd.ts's `activeState()` treats `systemctl is-active`'s
   * non-zero-but-expected exit. Any OTHER failure (grep missing, a real
   * permission error with a different exit code, ...) still propagates --
   * the sole caller (`discover()`) already wraps this in
   * `.catch(() => null)`, so that failure mode is unaffected either way.
   */
  private async findServiceForFifo(fifoPath: string): Promise<ExistingService | null> {
    let stdout: string;
    try {
      const result = await run('grep', ['-rlF', fifoPath, '/etc/systemd/system/']);
      stdout = result.stdout;
    } catch (err) {
      if (err instanceof ExecError && err.exitCode === 1) {
        stdout = err.stdout;
      } else {
        throw err;
      }
    }

    let filePath = '';
    let content = '';
    for (const file of stdout.trim().split('\n').filter(f => f.endsWith('.service'))) {
      const text = await fs.readFile(file, 'utf-8');
      // grep also lists units whose FIFO path only starts with this one.
      if (mentionsPath(text, fifoPath)) {
        filePath = file;
        content = text;
        break;
      }
    }
    if (!filePath) return null;
    const name = path.basename(filePath, '.service');

    const urlMatch = content.match(/-i\s+"?([^\s"]+)"?/);
    const url = urlMatch ? urlMatch[1].replace(/%%/g, '%') : '';
    const reconnect = content.includes('-reconnect 1');
    const reconnectStreamed = content.includes('-reconnect_streamed 1');
    const reconnectAtEof = content.includes('-reconnect_at_eof 1');
    const delayMatch = content.match(/-reconnect_delay_max\s+(\d+)/);
    const reconnectDelayMax = delayMatch ? parseInt(delayMatch[1]) : 30;

    let isActive = false;
    try {
      isActive = await systemdIsActive(`${name}.service`);
    } catch {}

    return { name, filePath, url, reconnect, reconnectStreamed, reconnectAtEof, reconnectDelayMax, isActive };
  }

  /**
   * Adopts an unmanaged pipe source discovered via `discover()`.
   *
   * SECURITY: `data.existingServiceName` is caller-supplied (arrives
   * straight from the HTTP request body via routes/pipeSources.ts) and
   * MUST NEVER be trusted on its own -- it used to be interpolated directly
   * into `systemctl stop/disable` and `rm -f` shell commands run as root,
   * which was a real, currently-exploitable command injection (see Task 6
   * brief / design-spec finding #1). It is now only ever used after being
   * matched, byte-for-byte, against a `name` that THIS SERVER just found by
   * independently re-scanning `/etc/systemd/system/` via `discover()` (=>
   * `findServiceForFifo()`) for a real unit file referencing a FIFO path
   * that's both actually present in `snapserver.conf`'s stream sources and
   * not already managed by this app. An attacker-supplied string that
   * doesn't correspond to a real, currently-discoverable, unmanaged unit
   * can never reach `systemdControl()`/`removeServiceFile()` -- the match
   * check below rejects the whole call before any DB row is even created
   * or any privileged command is run.
   */
  async adopt(data: AdoptInput): Promise<PipeSource> {
    this.assertNoSlugCollision(data.name);

    let matchedServiceName: string | undefined;
    let source: DiscoveredPipe | undefined;

    // `fifoPath` names which discovered source is being imported. Like
    // existingServiceName, it only selects an entry discover() found itself.
    if (data.fifoPath) {
      source = (await this.discover()).find(d => d.fifoPath === data.fifoPath);
      if (!source) throw new PipeSourceInputError('fifoPath does not match any discovered, unmanaged pipe source');
    }

    if (data.type === 'radio' && data.existingServiceName) {
      // Defense in depth: syntax-validate before anything else, even though
      // the discover()-match check below is the actual authorization.
      assertValidUnitName(`${data.existingServiceName}.service`);

      const discovered = await this.discover();
      const match = discovered.find(
        d => d.detectedType === 'radio' && d.existingService?.name === data.existingServiceName,
      );
      if (!match) {
        throw new PipeSourceInputError('existingServiceName does not match any discovered, unmanaged pipe service');
      }
      matchedServiceName = data.existingServiceName;
      source ??= match;
    }

    const id = randomUUID();
    db.prepare(`
      INSERT INTO radio_pipe_streams (id, name, type, url, reconnect, reconnect_streamed, reconnect_at_eof, reconnect_delay_max, idle_threshold, enabled)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id, data.name, data.type, data.url,
      data.reconnect ? 1 : 0, data.reconnectStreamed ? 1 : 0, data.reconnectAtEof ? 1 : 0,
      data.reconnectDelayMax, data.idleThreshold, data.enabled ? 1 : 0
    );

    const pipe = this.getById(id)!;
    const fifoPath = getFifoPath(pipe.name);
    const movesFifo = source !== undefined && source.fifoPath !== fifoPath;

    if (data.type === 'radio') {
      if (matchedServiceName) {
        const oldUnit = `${matchedServiceName}.service`;
        await systemdControl(oldUnit, 'stop').catch(() => {});
        await systemdControl(oldUnit, 'disable').catch(() => {});
        await removeServiceFile(matchedServiceName).catch(() => {});
      }
      await this.writeRadioServiceFile(pipe);
      await daemonReload();
      if (pipe.enabled) {
        const unit = toUnit(pipe.name);
        assertValidUnitName(unit);
        await systemdControl(unit, 'enable').catch(() => {});
        await systemdControl(unit, 'start').catch(() => {});
      }
    } else if (movesFifo) {
      await this.writeMpdOutput(pipe.name, fifoPath);
      await this.removeMpdOutput(source!.fifoPath);
      await systemdControl(MPD_UNIT, 'restart').catch(() => {});
    }

    // From here on the source writes to the FIFO this app derives from its
    // name, so snapserver has to read that one too. When the path is already
    // the same, the entry in snapserver.conf is kept as the admin wrote it.
    if (movesFifo) {
      await configService.removeStreamSourceByFifo(source!.fifoPath);
      await configService.addStreamSource(buildSourceUri(pipe));
    }
    return pipe;
  }

  async getConfigContent(id: string): Promise<{ content: string; filePath: string }> {
    const pipe = this.getById(id);
    if (!pipe) throw new Error(`Pipe source ${id} not found`);

    if (pipe.type === 'radio') {
      const filePath = getServiceFilePath(pipe.name);
      const content = await fs.readFile(filePath, 'utf-8');
      return { content, filePath };
    } else {
      const confPath = await findMpdConf();
      if (!confPath) throw new Error('mpd.conf not found');
      const full = await fs.readFile(confPath, 'utf-8');
      const block = extractMpdOutputBlock(full, getFifoPath(pipe.name));
      return { content: block, filePath: confPath };
    }
  }

  /** The on-disk unit, so custom units stay editable, or the generated one when there is no file. */
  private async radioUnitBaseline(pipe: PipeSource): Promise<string> {
    try {
      return (await this.getConfigContent(pipe.id)).content;
    } catch {
      return buildRadioServiceContent(pipe);
    }
  }

  /**
   * Task 14: hardened raw-config editor for `PUT /:id/config`. This is an
   * intentional power-user override -- the admin can already view and fully
   * overwrite a pipe's unit file / mpd.conf block (see this class's
   * `getConfigContent()`) -- so the checks below are RELIABILITY guards
   * (catch a syntax mistake before it breaks a running pipe, keep a way
   * back), not an authorization boundary.
   *
   * Order of operations for the `radio` branch: (1) cheap, synchronous
   * section-structure check -- `assertAllowedRadioUnitSections()`; (2)
   * protected directive check -- `assertProtectedDirectivesUnchanged()`
   * against the on-disk unit (or the generated one when there is no file);
   * (3) `systemd-analyze verify` on a temp file --
   * `verifyRadioServiceContent()`; (4) only once all pass does this back up
   * the CURRENT on-disk content (best-effort -- see
   * `backupCurrentConfig()`) and then actually install the new content.
   * A rejection at (1), (2) or (3) throws before anything on disk changes and
   * before any systemd call is made. `mpd`-type pipes have no unit-file
   * syntax to verify (their content is an `audio_output {}` block inside
   * `mpd.conf`) -- they skip straight to the backup step.
   */
  async setConfigContent(id: string, content: string): Promise<void> {
    const pipe = this.getById(id);
    if (!pipe) throw new Error(`Pipe source ${id} not found`);

    if (pipe.type === 'radio') {
      assertAllowedRadioUnitSections(content);
      assertProtectedDirectivesUnchanged(content, await this.radioUnitBaseline(pipe));
      await verifyRadioServiceContent(content);
    }

    await this.backupCurrentConfig(id);

    if (pipe.type === 'radio') {
      await installPrivilegedFile(getServiceFilePath(pipe.name), content, { mode: 0o644 });
      await daemonReload();
      const unit = toUnit(pipe.name);
      assertValidUnitName(unit);
      await systemdControl(unit, 'restart').catch(() => {});
    } else {
      const confPath = await findMpdConf();
      if (!confPath) throw new Error('mpd.conf not found');
      const full = await fs.readFile(confPath, 'utf-8');
      const fifoPath = getFifoPath(pipe.name);
      const cleaned = removeMpdOutputBlock(full, fifoPath);
      const newContent = cleaned.trimEnd() + '\n\n' + content.trim() + '\n';
      await installPrivilegedFile(confPath, newContent);
      await systemdControl(MPD_UNIT, 'restart').catch(() => {});
    }
  }

  /**
   * Task 14, requirement 3: saves whatever is CURRENTLY on disk for this
   * pipe into the single-slot `pipe_source_config_backup` table, just
   * before `setConfigContent()` overwrites it with new content. Reuses the
   * existing, unmodified `getConfigContent()` read path -- if that throws
   * (most commonly a first-time edit where the file doesn't exist yet, but
   * also any other read failure), there is nothing to preserve, so this
   * is a no-op rather than a hard failure that would block the edit itself.
   *
   * The `INSERT ... ON CONFLICT(pipe_id) DO UPDATE` upsert is what keeps
   * this to exactly ONE backup slot per pipe (per the plan's singular "la
   * versión previa") -- a second edit overwrites the first backup row
   * rather than accumulating a history.
   */
  private async backupCurrentConfig(id: string): Promise<void> {
    let previous: string;
    try {
      ({ content: previous } = await this.getConfigContent(id));
    } catch {
      return;
    }
    db.prepare(`
      INSERT INTO pipe_source_config_backup (pipe_id, content, saved_at)
      VALUES (?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(pipe_id) DO UPDATE SET content = excluded.content, saved_at = excluded.saved_at
    `).run(id, previous);
  }

  /**
   * Task 14, requirement 3: restores the single previously-backed-up
   * version for this pipe. Deliberately routes through the SAME
   * `setConfigContent()` call every other write goes through -- a rollback
   * is not a bypass of the section-allowlist/`systemd-analyze` checks, it's
   * just another edit whose content happens to come from the backup table
   * instead of the request body.
   *
   * Because `setConfigContent()` itself backs up whatever is on disk before
   * installing, calling it here to install the backed-up content
   * automatically re-backs-up the content being rolled back FROM into the
   * same slot. That gives free undo/redo: a second `rollbackConfig()` call
   * restores what the first one just replaced. No extra bookkeeping is
   * needed for this to work.
   */
  async rollbackConfig(id: string): Promise<void> {
    const pipe = this.getById(id);
    if (!pipe) throw new Error(`Pipe source ${id} not found`);

    const row = db.prepare('SELECT content FROM pipe_source_config_backup WHERE pipe_id = ?').get(id) as
      | { content: string }
      | undefined;
    if (!row) throw new Error('No previous version to roll back to');

    await this.setConfigContent(id, row.content);
  }

  private async writeRadioServiceFile(pipe: PipeSource): Promise<void> {
    await installPrivilegedFile(getServiceFilePath(pipe.name), buildRadioServiceContent(pipe), { mode: 0o644 });
  }

  private async writeMpdOutput(name: string, fifoPath: string): Promise<void> {
    await ensureRuntimeDir();
    const confPath = await findMpdConf();
    if (!confPath) throw new Error('mpd.conf not found — is MPD installed?');
    const content = await fs.readFile(confPath, 'utf-8');
    const cleaned = removeMpdOutputBlock(content, fifoPath);
    const newContent = cleaned.trimEnd() + buildMpdAudioOutputBlock(name, fifoPath) + '\n';
    await installPrivilegedFile(confPath, newContent, { mode: 0o640 });
  }

  private async removeMpdOutput(fifoPath: string): Promise<void> {
    const confPath = await findMpdConf();
    if (!confPath) return;
    const content = await fs.readFile(confPath, 'utf-8');
    const newContent = removeMpdOutputBlock(content, fifoPath);
    if (newContent === content) return;
    await installPrivilegedFile(confPath, newContent);
  }
}

export const pipeSourceService = new PipeSourceService();
