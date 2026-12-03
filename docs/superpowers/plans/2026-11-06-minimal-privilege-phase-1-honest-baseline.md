# Minimal Privilege, Phase 1: Honest Baseline Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Stop running generated radio and snapclient units as root, stop the raw editor changing who or what a unit runs, and make `SECURITY.md` state the real privilege model.

**Architecture:** A small `platform/unitFile.ts` module parses systemd units and owns the `snapaudio` account constants. Radio and snapclient builders add `User=snapaudio`, the raw editor compares protected directives against the on-disk unit, and a startup migration regenerates only units whose `ExecStart` matches the generated form. The installer creates `snapaudio` before the app restarts.

**Tech Stack:** TypeScript, Express, `node:test` with `ts-node`, bash, systemd.

**Spec:** `docs/superpowers/specs/2026-11-06-minimal-privilege-mode-design.md` (delivery order, phase 1)

## Global Constraints

- This plan covers phase 1 only. It does not add `--privileges`, the helper, template units, or the updater.
- Unprivileged account: user `snapaudio`, group `audio`.
- Protected directives: `ExecStart*`, `ExecStop*`, `ExecReload`, `ExecCondition`, `User`, `Group`, `DynamicUser`, `SupplementaryGroups`, `Environment*`, `PAMName`, `AmbientCapabilities`.
- Migration must never silently change a custom unit: a differing `ExecStart` is left unchanged and logged.
- `SECURITY.md` must state that the current install is root-equivalent. Do not describe the protected directive check as a security boundary.
- Do not edit `CHANGELOG.md`; it is generated from commits.
- Stage explicit paths only. `package-lock.json` and `pnpm-lock.yaml` have unrelated local changes and must not be committed.
- Commit messages use conventional prefixes and end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Work on a branch, not `main`.

## File Structure

| File | Change | Responsibility |
|---|---|---|
| `server/src/platform/unitFile.ts` | Create | Parse units, compare protected directives, account constants |
| `server/src/platform/unitFile.test.ts` | Create | Parser and comparison tests |
| `server/src/services/pipeSources.ts` | Modify | Radio unit account, editor check, migration, `chgrp` removal |
| `server/src/services/pipeSources.test.ts` | Modify | Radio tests and fixtures |
| `server/src/services/snapclientInstances.ts` | Modify | Snapclient unit account, migration |
| `server/src/services/snapclientInstances.test.ts` | Modify | Snapclient tests |
| `server/src/index.ts` | Modify | Run migrations at startup |
| `scripts/install.sh` | Modify | Create `snapaudio` |
| `scripts/test-container-integration.sh` | Modify | Assert the real unit account |
| `SECURITY.md` | Modify | State the real privilege model |
| `scripts/sudoers.d/snapcast-manager` | Modify | Correct the same claim in comments |

Run server tests from `server/`:

```bash
LOG_LEVEL=silent node --test --require ts-node/register src/platform/unitFile.test.ts
```

---

### Task 1: Unit file parsing and protected directives

**Files:**
- Create: `server/src/platform/unitFile.ts`
- Test: `server/src/platform/unitFile.test.ts`

**Interfaces:**
- Produces:
  - `UNPRIVILEGED_USER: 'snapaudio'`
  - `UNPRIVILEGED_GROUP: 'audio'`
  - `directiveValues(content: string, key: string): string[]`
  - `assertProtectedDirectivesUnchanged(content: string, baseline: string): void`
  - `unprivilegedUserExists(): Promise<boolean>`

- [ ] **Step 1: Write the failing test**

```ts
// server/src/platform/unitFile.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  assertProtectedDirectivesUnchanged,
  directiveValues,
  unprivilegedUserExists,
} from './unitFile';
import * as execModule from './exec';

const BASELINE = `[Unit]
Description=base

[Service]
User=snapaudio
Group=audio
Restart=always
ExecStartPre=+/bin/true
ExecStart=/usr/bin/ffmpeg -i "https://example.com/a.mp3"
`;

test('directiveValues returns every value in file order', () => {
  const unit = '[Service]\nExecStartPre=/bin/a\nExecStartPre=/bin/b\n';
  assert.deepEqual(directiveValues(unit, 'ExecStartPre'), ['/bin/a', '/bin/b']);
});

test('directiveValues ignores comments and tolerates spaces around =', () => {
  const unit = '[Service]\n# User=commented\n; User=alsocommented\nUser = root\n';
  assert.deepEqual(directiveValues(unit, 'User'), ['root']);
});

test('directiveValues joins backslash continuation lines', () => {
  const unit = '[Service]\nExecStart=/bin/a \\\n  --flag\n';
  assert.deepEqual(directiveValues(unit, 'ExecStart'), ['/bin/a    --flag']);
});

test('unprotected changes are allowed', () => {
  const edited = BASELINE.replace('Restart=always', 'Restart=on-failure')
    .replace('Description=base', 'Description=edited');
  assert.doesNotThrow(() => assertProtectedDirectivesUnchanged(edited, BASELINE));
});

test('changing User is rejected', () => {
  const edited = BASELINE.replace('User=snapaudio', 'User=root');
  assert.throws(() => assertProtectedDirectivesUnchanged(edited, BASELINE), /User/);
});

test('removing User is rejected', () => {
  const edited = BASELINE.replace('User=snapaudio\n', '');
  assert.throws(() => assertProtectedDirectivesUnchanged(edited, BASELINE), /User/);
});

test('adding a second ExecStartPre is rejected', () => {
  const edited = BASELINE.replace('ExecStart=', 'ExecStartPre=/bin/evil\nExecStart=');
  assert.throws(() => assertProtectedDirectivesUnchanged(edited, BASELINE), /ExecStartPre/);
});

test('reordering ExecStartPre lines is rejected', () => {
  const base = '[Service]\nExecStartPre=/bin/a\nExecStartPre=/bin/b\n';
  const edited = '[Service]\nExecStartPre=/bin/b\nExecStartPre=/bin/a\n';
  assert.throws(() => assertProtectedDirectivesUnchanged(edited, base), /ExecStartPre/);
});

test('adding Environment, EnvironmentFile or AmbientCapabilities is rejected', () => {
  for (const line of ['Environment=LD_PRELOAD=/x.so', 'EnvironmentFile=/x', 'AmbientCapabilities=CAP_SYS_ADMIN']) {
    const edited = BASELINE.replace('Restart=always', `${line}\nRestart=always`);
    assert.throws(() => assertProtectedDirectivesUnchanged(edited, BASELINE), /Environment|AmbientCapabilities/);
  }
});

test('a continuation line cannot hide a protected change', () => {
  const edited = BASELINE.replace('Restart=always', 'Restart=always\nUser=\\\nroot');
  assert.throws(() => assertProtectedDirectivesUnchanged(edited, BASELINE), /User/);
});

test('unprivilegedUserExists reflects whether id succeeds', async () => {
  const original = execModule.run;
  try {
    (execModule as any).run = async () => ({ stdout: '999\n', stderr: '' });
    assert.equal(await unprivilegedUserExists(), true);
    (execModule as any).run = async () => { throw new Error('no such user'); };
    assert.equal(await unprivilegedUserExists(), false);
  } finally {
    (execModule as any).run = original;
  }
});
```

Add the same `// @ts-nocheck` header used by `server/src/services/pipeSources.test.ts` if type stripping fails on the `(execModule as any)` assignments.

- [ ] **Step 2: Run test to verify it fails**

Run: `cd server && LOG_LEVEL=silent node --test --require ts-node/register src/platform/unitFile.test.ts`
Expected: FAIL with `Cannot find module './unitFile'`

- [ ] **Step 3: Write minimal implementation**

```ts
// server/src/platform/unitFile.ts
// Parses systemd unit files for two callers: the raw radio unit editor, which
// must not change who or what a unit runs, and the startup migration, which
// must recognize units this app generated. This protects reliability against
// mistakes. It is not a security boundary: see SECURITY.md.
import { run } from './exec';

/** Unprivileged account for generated radio and snapclient units. */
export const UNPRIVILEGED_USER = 'snapaudio';
export const UNPRIVILEGED_GROUP = 'audio';

const PROTECTED_DIRECTIVE_RE =
  /^(ExecStart\w*|ExecStop\w*|ExecReload|ExecCondition|User|Group|DynamicUser|SupplementaryGroups|Environment\w*|PAMName|AmbientCapabilities)$/;

interface UnitDirective {
  key: string;
  value: string;
}

function parseUnitDirectives(content: string): UnitDirective[] {
  const directives: UnitDirective[] = [];
  // systemd joins a trailing backslash with the next line, replacing it with a space.
  const lines = content.replace(/\\\r?\n/g, ' ').split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#') || line.startsWith(';') || line.startsWith('[')) continue;
    const match = line.match(/^([A-Za-z][A-Za-z0-9-]*)\s*=\s*(.*)$/);
    if (match) directives.push({ key: match[1]!, value: match[2]! });
  }
  return directives;
}

/** Every value of `key`, in file order. */
export function directiveValues(content: string, key: string): string[] {
  return parseUnitDirectives(content)
    .filter(d => d.key === key)
    .map(d => d.value);
}

function protectedDirectives(content: string): UnitDirective[] {
  return parseUnitDirectives(content).filter(d => PROTECTED_DIRECTIVE_RE.test(d.key));
}

/**
 * Throws if `content` differs from `baseline` in any protected directive.
 * Order counts, because reordering Exec lines changes behavior.
 */
export function assertProtectedDirectivesUnchanged(content: string, baseline: string): void {
  const next = protectedDirectives(content);
  const current = protectedDirectives(baseline);
  const keys = new Set([...next, ...current].map(d => d.key));
  const changed = [...keys].filter(key => {
    const pick = (list: UnitDirective[]) => JSON.stringify(list.filter(d => d.key === key).map(d => d.value));
    return pick(next) !== pick(current);
  });
  if (changed.length > 0) {
    throw new Error(
      `Cannot change protected unit directive(s): ${changed.sort().join(', ')}. ` +
      'Edit the pipe source settings instead.',
    );
  }
}

/** False on any `id` failure, so callers can skip work and warn. */
export async function unprivilegedUserExists(): Promise<boolean> {
  try {
    await run('id', ['-u', UNPRIVILEGED_USER]);
    return true;
  } catch {
    return false;
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd server && LOG_LEVEL=silent node --test --require ts-node/register src/platform/unitFile.test.ts`
Expected: PASS, 11 tests

- [ ] **Step 5: Commit**

```bash
git add server/src/platform/unitFile.ts server/src/platform/unitFile.test.ts
git commit -m "feat(platform): add unit file parsing and protected directive check"
```

---

### Task 2: Run radio units as `snapaudio`

**Files:**
- Modify: `server/src/services/pipeSources.ts:245-287` (`buildRadioServiceContent`), `:446-486` (`ensureRuntimeDir`)
- Test: `server/src/services/pipeSources.test.ts`

**Interfaces:**
- Consumes: `UNPRIVILEGED_USER`, `UNPRIVILEGED_GROUP` from `platform/unitFile.ts`
- Produces: exported `buildRadioServiceContent(pipe: PipeSource): string`

- [ ] **Step 1: Write the failing test**

Add `buildRadioServiceContent` to the existing import from `../services/pipeSources`, then add after the test ending near line 830:

```ts
test('radio units run as snapaudio while ExecStartPre keeps root for /run setup', async () => {
  const calls: Call[] = [];
  const restorePlatform = stubAllPlatformCalls(calls);
  try {
    const pipe = await pipeSourceService.create({
      name: uniqueName('unprivileged-pipe'),
      type: 'radio',
      url: 'https://example.com/unprivileged-stream.mp3',
      reconnect: true,
      reconnectStreamed: true,
      reconnectAtEof: true,
      reconnectDelayMax: 30,
      idleThreshold: 15000,
      enabled: false,
    });

    const content = calls.find(c => c.kind === 'files.installPrivilegedFile')!.args[1] as string;
    assert.match(content, /^User=snapaudio$/m);
    assert.match(content, /^Group=audio$/m);
    assert.match(content, /^ExecStartPre=\+\/bin\/bash -c /m);
    assert.match(content, /^ExecStart=\/bin\/bash -o pipefail -c /m);
    assert.equal(buildRadioServiceContent(pipe), content);
  } finally {
    restorePlatform();
  }
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd server && LOG_LEVEL=silent node --test --require ts-node/register src/services/pipeSources.test.ts`
Expected: FAIL, `buildRadioServiceContent` is not exported

- [ ] **Step 3: Write minimal implementation**

Add to the imports in `pipeSources.ts`:

```ts
import { UNPRIVILEGED_GROUP, UNPRIVILEGED_USER } from '../platform/unitFile';
```

Replace the doc comment above `buildRadioServiceContent` with:

```ts
/**
 * `ffmpeg` parses remote, untrusted streams, so the unit runs as an
 * unprivileged account. Only `ExecStartPre` keeps root through systemd's `+`
 * prefix: a radio unit can start before `snapmanager.service` recreates
 * `/run/snapcast-manager` after a reboot. That line is generated from the
 * slugged pipe name and never contains user-supplied text.
 *
 * The FIFO stays group `audio`, mode 660, so `snapaudio` writes it and
 * snapserver reads it.
 */
```

Change the function signature to `export function buildRadioServiceContent(pipe: PipeSource): string {`, then edit the template:

```ts
[Service]
Type=simple
User=${UNPRIVILEGED_USER}
Group=${UNPRIVILEGED_GROUP}
Restart=always
RestartSec=5
ExecStartPre=+/bin/bash -c 'mkdir -p -m 0770 ${RUNTIME_DIR} && chgrp audio ${RUNTIME_DIR} 2>/dev/null || true; test -p ${fifo} || mkfifo -m 660 ${fifo}; chgrp audio ${fifo} 2>/dev/null || true'
```

`ExecStart=` and everything after it stay unchanged.

Also remove the second `try`/`catch` from `ensureRuntimeDir()`, the one calling `chgrp`, because `sudoers` never granted `chgrp` and `RuntimeDirectory=` already sets group `audio`. Replace that function's doc comment with:

```ts
/**
 * Best-effort `mkdir` for the MPD path. Group ownership comes from
 * `RuntimeDirectory=` in `snapmanager.service`, so no `chgrp` is needed here.
 * A real failure surfaces later as MPD's own `mkfifo` error.
 */
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd server && LOG_LEVEL=silent node --test --require ts-node/register src/services/pipeSources.test.ts`
Expected: PASS, including the existing `ExecStartPre` test, whose substring checks still match

- [ ] **Step 5: Commit**

```bash
git add server/src/services/pipeSources.ts server/src/services/pipeSources.test.ts
git commit -m "fix(pipes): run radio units as snapaudio instead of root"
```

---

### Task 3: Protect directives in the raw radio editor

**Files:**
- Modify: `server/src/services/pipeSources.ts:1190-1218` (`setConfigContent` and its docs), `:292-315` (section check doc)
- Test: `server/src/services/pipeSources.test.ts:1345-1790`

**Interfaces:**
- Consumes: `assertProtectedDirectivesUnchanged`, `buildRadioServiceContent`

- [ ] **Step 1: Update fixtures**

The existing fixtures contain units whose `ExecStart` differs from what is on disk, so they would fail the new check. Replace `VALID_RADIO_UNIT` near line 1369 with:

```ts
/** A radio unit that only differs from the generated one in unprotected directives. */
function validRadioUnit(pipe, description = 'hand-edited') {
  return buildRadioServiceContent(pipe).replace(/^Description=.*$/m, `Description=${description}`);
}
```

Then, from line 1387 up to the end of the rollback tests:

- Replace each `VALID_RADIO_UNIT` with `validRadioUnit(pipe)`.
- Replace each radio literal `'[Unit]\nDescription=<x>\n'` with `validRadioUnit(pipe, '<x>')`, including the on-disk values assigned to `oldContent` and `currentOnDisk`.
- Leave the test near line 1494 alone, because its `[Timer]` content must still fail the section check.
- Leave the `mpd` test near line 1638 and the stubbed `rollbackConfig()` test near line 1709 alone.

Replace the body of the test near line 1526 with the version below, and rename it `setConfigContent() (radio): unprotected directives remain freely editable`:

```ts
  const calls: Call[] = [];
  const restorePlatform = stubAllPlatformCalls(calls);
  try {
    const pipe = await createRadioPipeForConfigTests('task14-section-ok', calls);
    const unusualButAllowed = validRadioUnit(pipe)
      .replace('Restart=always', 'Restart=on-failure')
      .replace('RestartSec=5', 'RestartSec=17');

    await pipeSourceService.setConfigContent(pipe.id, unusualButAllowed);

    const installCalls = calls.filter(c => c.kind === 'files.installPrivilegedFile');
    assert.equal(installCalls.length, 1);
  } finally {
    restorePlatform();
  }
```

- [ ] **Step 2: Write the failing tests**

Add after the rewritten test:

```ts
test('setConfigContent() (radio): changing User is rejected before anything is written', async () => {
  const calls: Call[] = [];
  const restorePlatform = stubAllPlatformCalls(calls);
  try {
    const pipe = await createRadioPipeForConfigTests('protected-user', calls);
    const edited = validRadioUnit(pipe).replace('User=snapaudio', 'User=root');

    await assert.rejects(() => pipeSourceService.setConfigContent(pipe.id, edited), /User/);

    assert.equal(calls.filter(c => c.kind === 'files.installPrivilegedFile').length, 0);
    assert.equal(getBackupRow(pipe.id), undefined);
  } finally {
    restorePlatform();
  }
});

test('setConfigContent() (radio): changing ExecStart is rejected', async () => {
  const calls: Call[] = [];
  const restorePlatform = stubAllPlatformCalls(calls);
  try {
    const pipe = await createRadioPipeForConfigTests('protected-exec', calls);
    const edited = validRadioUnit(pipe).replace(/^ExecStart=.*$/m, 'ExecStart=/bin/sh -c "id"');

    await assert.rejects(() => pipeSourceService.setConfigContent(pipe.id, edited), /ExecStart/);
  } finally {
    restorePlatform();
  }
});

test('setConfigContent() (radio): a custom on-disk unit stays editable without changing its ExecStart', async () => {
  const calls: Call[] = [];
  const restorePlatform = stubAllPlatformCalls(calls);
  try {
    const pipe = await createRadioPipeForConfigTests('protected-custom', calls);
    const onDisk = '[Service]\nType=simple\nRestart=always\nExecStart=/opt/custom/run\n';
    const destPath = `/etc/systemd/system/${getSystemdServiceName(pipe.name)}.service`;
    const restoreFs = stubFsPromises({
      readFile: async (p: string) => {
        if (p === destPath) return onDisk;
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
    });
    try {
      await pipeSourceService.setConfigContent(pipe.id, onDisk.replace('Restart=always', 'Restart=no'));
      assert.equal(calls.filter(c => c.kind === 'files.installPrivilegedFile').length, 1);
    } finally {
      restoreFs();
    }
  } finally {
    restorePlatform();
  }
});
```

- [ ] **Step 3: Run tests to verify the new ones fail**

Run: `cd server && LOG_LEVEL=silent node --test --require ts-node/register src/services/pipeSources.test.ts`
Expected: FAIL on the first two new tests, because nothing rejects yet

- [ ] **Step 4: Write minimal implementation**

Extend the import from `../platform/unitFile`:

```ts
import {
  assertProtectedDirectivesUnchanged,
  UNPRIVILEGED_GROUP,
  UNPRIVILEGED_USER,
} from '../platform/unitFile';
```

In `setConfigContent()`, change the radio pre-check to:

```ts
    if (pipe.type === 'radio') {
      assertAllowedRadioUnitSections(content);
      assertProtectedDirectivesUnchanged(content, await this.radioUnitBaseline(pipe));
      await verifyRadioServiceContent(content);
    }
```

Add this private method directly above `setConfigContent()`:

```ts
  /** The on-disk unit, so custom units stay editable, or the generated one when there is no file. */
  private async radioUnitBaseline(pipe: PipeSource): Promise<string> {
    try {
      return (await this.getConfigContent(pipe.id)).content;
    } catch {
      return buildRadioServiceContent(pipe);
    }
  }
```

In the `setConfigContent()` doc comment, replace the order of operations with: (1) section check, (2) protected directive check, (3) `systemd-analyze verify`, (4) backup and install. In the doc comment for `assertAllowedRadioUnitSections()`, replace the sentence starting "Deliberately does NOT inspect" with:

```
 * Directive values are checked separately by
 * `assertProtectedDirectivesUnchanged()`.
```

- [ ] **Step 5: Run tests to verify they pass**

Run: `cd server && LOG_LEVEL=silent node --test --require ts-node/register src/services/pipeSources.test.ts`
Expected: PASS

- [ ] **Step 6: Commit**

```bash
git add server/src/services/pipeSources.ts server/src/services/pipeSources.test.ts
git commit -m "fix(pipes): stop raw editor changing who or what a radio unit runs"
```

---

### Task 4: Run snapclient instances as `snapaudio`

**Files:**
- Modify: `server/src/services/snapclientInstances.ts:78-94`
- Test: `server/src/services/snapclientInstances.test.ts`

**Interfaces:**
- Consumes: `UNPRIVILEGED_USER`, `UNPRIVILEGED_GROUP`
- Produces: exported `buildServiceContent(instance: Omit<SnapclientInstance, 'status'>): string`

- [ ] **Step 1: Write the failing test**

Add after the `createInstance() writes the env and service files` test:

```ts
test('snapclient instance units run as snapaudio', async () => {
  const calls: Call[] = [];
  const restore = stubAllPlatformCalls(calls);
  try {
    const instance = await snapclientInstanceService.createInstance({
      name: uniqueName('unprivileged-client'),
      host: '127.0.0.1',
      port: 1704,
      soundcard: 'hw:CARD=PCH,DEV=0',
    });

    const svcCall = calls.find(
      c => c.kind === 'files.installPrivilegedFile'
        && c.args[0] === `/etc/systemd/system/snapclient-manager-${instance.id}.service`,
    );
    assert.match(svcCall!.args[1], /^User=snapaudio$/m);
    assert.match(svcCall!.args[1], /^Group=audio$/m);
  } finally {
    restore();
  }
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd server && LOG_LEVEL=silent node --test --require ts-node/register src/services/snapclientInstances.test.ts`
Expected: FAIL, `User=snapaudio` not found

- [ ] **Step 3: Write minimal implementation**

Add the import and export the builder:

```ts
import { UNPRIVILEGED_GROUP, UNPRIVILEGED_USER } from '../platform/unitFile';
```

```ts
export function buildServiceContent(instance: Omit<SnapclientInstance, 'status'>): string {
  return `[Unit]
Description=Snapcast client - ${instance.name}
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
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd server && LOG_LEVEL=silent node --test --require ts-node/register src/services/snapclientInstances.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add server/src/services/snapclientInstances.ts server/src/services/snapclientInstances.test.ts
git commit -m "fix(snapclient): run managed instances as snapaudio instead of root"
```

---

### Task 5: Migrate existing units at startup

**Files:**
- Modify: `server/src/services/pipeSources.ts` (new methods after `scanForSlugCollisions`)
- Modify: `server/src/services/snapclientInstances.ts` (new methods after `updateInstance`)
- Modify: `server/src/index.ts:169-188`
- Test: `server/src/services/pipeSources.test.ts`, `server/src/services/snapclientInstances.test.ts`

**Interfaces:**
- Consumes: `directiveValues`, `unprivilegedUserExists`, `buildRadioServiceContent`, `buildServiceContent`
- Produces: `pipeSourceService.migrateRadioUnitsToUnprivileged(): Promise<void>`, `snapclientInstanceService.migrateUnitsToUnprivileged(): Promise<void>`. Neither throws.

- [ ] **Step 1: Write the failing radio tests**

Add to `pipeSources.test.ts`:

```ts
function legacyRadioUnit(pipe) {
  return buildRadioServiceContent(pipe).replace(/^User=.*\n/m, '').replace(/^Group=.*\n/m, '');
}

function installsTo(calls: Call[], destPath: string) {
  return calls.filter(c => c.kind === 'files.installPrivilegedFile' && c.args[0] === destPath);
}

test('migrateRadioUnitsToUnprivileged() regenerates a generated unit that has no User=', async () => {
  const calls: Call[] = [];
  const restorePlatform = stubAllPlatformCalls(calls);
  try {
    const pipe = await createRadioPipeForConfigTests('migrate-generated', calls);
    const destPath = `/etc/systemd/system/${getSystemdServiceName(pipe.name)}.service`;
    const restoreRead = stubModuleFn(filesModule, 'readTextFile', async (p: string) => {
      if (p === destPath) return legacyRadioUnit(pipe);
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });
    try {
      await pipeSourceService.migrateRadioUnitsToUnprivileged();
      const installs = installsTo(calls, destPath);
      assert.equal(installs.length, 1);
      assert.match(installs[0].args[1], /^User=snapaudio$/m);
    } finally {
      restoreRead();
    }
  } finally {
    restorePlatform();
  }
});

test('migrateRadioUnitsToUnprivileged() leaves a custom ExecStart unchanged', async () => {
  const calls: Call[] = [];
  const restorePlatform = stubAllPlatformCalls(calls);
  try {
    const pipe = await createRadioPipeForConfigTests('migrate-custom', calls);
    const destPath = `/etc/systemd/system/${getSystemdServiceName(pipe.name)}.service`;
    const custom = legacyRadioUnit(pipe).replace(/^ExecStart=.*$/m, 'ExecStart=/opt/custom/run');
    const restoreRead = stubModuleFn(filesModule, 'readTextFile', async (p: string) => {
      if (p === destPath) return custom;
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });
    try {
      await pipeSourceService.migrateRadioUnitsToUnprivileged();
      assert.equal(installsTo(calls, destPath).length, 0);
    } finally {
      restoreRead();
    }
  } finally {
    restorePlatform();
  }
});

test('migrateRadioUnitsToUnprivileged() skips a unit that already sets User=', async () => {
  const calls: Call[] = [];
  const restorePlatform = stubAllPlatformCalls(calls);
  try {
    const pipe = await createRadioPipeForConfigTests('migrate-idempotent', calls);
    const destPath = `/etc/systemd/system/${getSystemdServiceName(pipe.name)}.service`;
    const restoreRead = stubModuleFn(filesModule, 'readTextFile', async (p: string) => {
      if (p === destPath) return buildRadioServiceContent(pipe);
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });
    try {
      await pipeSourceService.migrateRadioUnitsToUnprivileged();
      assert.equal(installsTo(calls, destPath).length, 0);
    } finally {
      restoreRead();
    }
  } finally {
    restorePlatform();
  }
});

test('migrateRadioUnitsToUnprivileged() changes nothing when snapaudio is missing', async () => {
  const calls: Call[] = [];
  const restorePlatform = stubAllPlatformCalls(calls);
  try {
    const pipe = await createRadioPipeForConfigTests('migrate-no-user', calls);
    const destPath = `/etc/systemd/system/${getSystemdServiceName(pipe.name)}.service`;
    const restoreRun = stubModuleFn(execModule, 'run', async (bin: string) => {
      if (bin === 'id') throw new Error('no such user');
      return { stdout: '', stderr: '' };
    });
    const restoreRead = stubModuleFn(filesModule, 'readTextFile', async () => legacyRadioUnit(pipe));
    try {
      await pipeSourceService.migrateRadioUnitsToUnprivileged();
      assert.equal(installsTo(calls, destPath).length, 0);
    } finally {
      restoreRead();
      restoreRun();
    }
  } finally {
    restorePlatform();
  }
});
```

- [ ] **Step 2: Write the failing snapclient tests**

Add `buildServiceContent` to the `snapclientInstances` import and `import * as filesModule from '../platform/files';` if not already present. Then add:

```ts
function legacyClientUnit(instance) {
  return buildServiceContent(instance).replace(/^User=.*\n/m, '').replace(/^Group=.*\n/m, '');
}

function clientUnitPath(id: string) {
  return `/etc/systemd/system/snapclient-manager-${id}.service`;
}

test('migrateUnitsToUnprivileged() regenerates a generated unit that has no User=', async () => {
  const instance = await createTestInstance();
  const calls: Call[] = [];
  const restore = stubAllPlatformCalls(calls);
  const restoreRead = stubModuleFn(filesModule, 'readTextFile', async (p: string) => {
    if (p === clientUnitPath(instance.id)) return legacyClientUnit(instance);
    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  });
  try {
    await snapclientInstanceService.migrateUnitsToUnprivileged();
    const svcCall = calls.find(
      c => c.kind === 'files.installPrivilegedFile' && c.args[0] === clientUnitPath(instance.id),
    );
    assert.match(svcCall!.args[1], /^User=snapaudio$/m);
    const restarts = calls.filter(
      c => c.kind === 'systemd.control' && c.args[0] === `snapclient-manager-${instance.id}.service` && c.args[1] === 'restart',
    );
    assert.equal(restarts.length, instance.enabled ? 1 : 0);
  } finally {
    restoreRead();
    restore();
  }
});

test('migrateUnitsToUnprivileged() leaves a custom ExecStart unchanged', async () => {
  const instance = await createTestInstance();
  const calls: Call[] = [];
  const restore = stubAllPlatformCalls(calls);
  const restoreRead = stubModuleFn(filesModule, 'readTextFile', async (p: string) => {
    if (p === clientUnitPath(instance.id)) {
      return legacyClientUnit(instance).replace(/^ExecStart=.*$/m, 'ExecStart=/opt/custom/run');
    }
    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  });
  try {
    await snapclientInstanceService.migrateUnitsToUnprivileged();
    assert.equal(calls.filter(c => c.kind === 'files.installPrivilegedFile').length, 0);
  } finally {
    restoreRead();
    restore();
  }
});
```

`createTestInstance()` returns a `SnapclientInstance`; its extra `status` field does not affect `buildServiceContent()`.

- [ ] **Step 3: Run tests to verify they fail**

Run: `cd server && LOG_LEVEL=silent node --test --require ts-node/register src/services/pipeSources.test.ts src/services/snapclientInstances.test.ts`
Expected: FAIL, both migration methods are undefined

- [ ] **Step 4: Implement the radio migration**

Add `directiveValues` and `unprivilegedUserExists` to the `unitFile` import in `pipeSources.ts`, then add to `PipeSourceService`:

```ts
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

    const current = JSON.stringify(directiveValues(onDisk, 'ExecStart'));
    const generated = JSON.stringify(directiveValues(buildRadioServiceContent(pipe), 'ExecStart'));
    if (current !== generated) {
      log.warn(`Radio unit for "${pipe.name}" has a custom ExecStart and still runs as root. Set User= manually.`);
      return;
    }
    await this.regenerateService(pipe.id);
  }
```

- [ ] **Step 5: Implement the snapclient migration**

In `snapclientInstances.ts`, import `readTextFile`, `logger` from `'../logger'`, and the `unitFile` helpers, then add near the top:

```ts
const log = logger.child({ component: 'snapclientInstances' });
```

Add to `SnapclientInstanceService`:

```ts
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
        await this.migrateOneUnit({
          id: row.id,
          name: row.name,
          host: row.host,
          port: row.port,
          soundcard: row.soundcard,
          hostId: row.host_id,
          instanceNum: row.instance_num ?? 1,
          enabled: row.enabled === 1,
        });
      } catch (err) {
        log.error({ err }, `Could not move snapclient instance "${row.name}" off root`);
      }
    }
  }

  private async migrateOneUnit(instance: Omit<SnapclientInstance, 'status'>): Promise<void> {
    let onDisk: string;
    try {
      onDisk = await readTextFile(serviceFileName(instance.id));
    } catch {
      return;
    }
    if (directiveValues(onDisk, 'User').length > 0) return;

    const current = JSON.stringify(directiveValues(onDisk, 'ExecStart'));
    const generated = JSON.stringify(directiveValues(buildServiceContent(instance), 'ExecStart'));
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
```

- [ ] **Step 6: Wire into startup**

In `server/src/index.ts`, add `import { snapclientInstanceService } from './services/snapclientInstances';` if it is not already imported. Add this after the `scanForSlugCollisions()` block:

```ts
  // Moves generated units off root. Runs after migrateFifoPaths() so a unit is
  // compared in its current form. Both calls already catch per-unit failures;
  // this try/catch keeps a bug here from stopping startup.
  try {
    await pipeSourceService.migrateRadioUnitsToUnprivileged();
    await snapclientInstanceService.migrateUnitsToUnprivileged();
  } catch (err) {
    log.error({ err }, '[startup] Moving generated units off root failed unexpectedly');
  }
```

- [ ] **Step 7: Run the full server suite and build**

Run: `cd server && npm test && npm run build`
Expected: all tests pass and `tsc` exits 0

- [ ] **Step 8: Commit**

```bash
git add server/src/services/pipeSources.ts server/src/services/pipeSources.test.ts server/src/services/snapclientInstances.ts server/src/services/snapclientInstances.test.ts server/src/index.ts
git commit -m "feat(migration): move generated units off root at startup"
```

---

### Task 6: Create `snapaudio` in the installer

**Files:**
- Modify: `scripts/install.sh:78`, `:147`, and after the block ending at `:861`
- Test: `scripts/test-container-integration.sh:325`

**Interfaces:**
- Produces: system user `snapaudio`, primary group `audio`, no login, created before `snapmanager.service` restarts.

- [ ] **Step 1: Write the failing integration assertions**

In `step_3_create_pipe_source()`, after the line `ok "systemd unit exists and references the right FIFO/URL: ...`, add:

```bash
  # The unit runs as the unprivileged account, and systemd itself agrees.
  id -u snapaudio >/dev/null 2>&1 || fail "Step 3: system user snapaudio does not exist"
  assert_file_contains "$PIPE1_UNIT" "User=snapaudio" "Step 3 unit file"
  local unit_user
  unit_user="$(systemctl show -p User --value "$(basename "$PIPE1_UNIT")")"
  [ "$unit_user" = "snapaudio" ] || fail "Step 3: systemd reports User='$unit_user', expected snapaudio"
  ok "radio unit runs as snapaudio"
```

The existing FIFO assertion above it proves the `+` `ExecStartPre` still creates the FIFO.

- [ ] **Step 2: Run the integration test to verify it fails**

Build and run the container the way `.github/workflows/container-integration.yml` does: read that workflow first and reuse its `docker build`, `docker run` and `docker exec` commands exactly.

Expected: FAIL at `Step 3: system user snapaudio does not exist`

- [ ] **Step 3: Implement**

After `SNAPMANAGER_USER="snapmanager"` on line 78, add:

```bash
# Unprivileged account for generated radio and snapclient units.
SNAPAUDIO_USER="snapaudio"
```

After the block that creates `$SNAPMANAGER_USER`, add:

```bash
    # --- 6a-1. Unprivileged account for generated audio units. Must exist before
    # the app restarts, because its startup migration points units at it. ---
    if ! id -u "$SNAPAUDIO_USER" >/dev/null 2>&1; then
        echo "Creating unprivileged system user '$SNAPAUDIO_USER' for radio and snapclient units..."
        if ! $SUDO useradd --system --no-create-home --shell /usr/sbin/nologin --gid audio "$SNAPAUDIO_USER"; then
            echo -e "${RED}[!] Failed to create the '$SNAPAUDIO_USER' user.${NC}"
            echo "Aborting BEFORE touching the systemd unit or restarting the service."
            exit 1
        fi
        echo -e "${GREEN}[OK] User '$SNAPAUDIO_USER' created.${NC}"
    else
        echo -e "${GREEN}[OK] User '$SNAPAUDIO_USER' already exists.${NC}"
    fi
```

In `uninstall_snapmanager()`, change the note on line 147 so it names both accounts: replace `'$SNAPMANAGER_USER'` in that message with `'$SNAPMANAGER_USER' and '$SNAPAUDIO_USER'`.

- [ ] **Step 4: Run checks**

Run: `bash -n scripts/install.sh && bash scripts/test-migration-detection.sh`
Expected: no syntax errors, all assertions pass

Then rerun the container test from Step 2.
Expected: PASS through every step. Step 7 restarts the app, which exercises the startup migration against the legacy adopted unit from Step 4.

If Docker cannot run the image locally, trigger `container-integration.yml` through `workflow_dispatch` on the branch after pushing, and report which one was used.

- [ ] **Step 5: Commit**

```bash
git add scripts/install.sh scripts/test-container-integration.sh
git commit -m "feat(install): create snapaudio account for generated units"
```

---

### Task 7: Correct the documented privilege model

**Files:**
- Modify: `SECURITY.md:19`, `:107-113`, `:191-201`, plus a new real-hardware item after line 488
- Modify: `scripts/sudoers.d/snapcast-manager` (package-management comment block)

**Interfaces:** None. Documentation only.

- [ ] **Step 1: Replace the threat model sentence on line 19**

```markdown
Snapcast Manager is designed for **trusted local/LAN environments only**. It runs as the unprivileged `snapmanager` account, but that account's `sudo` grants make it **equivalent to root**, as described under "Privilege model". Anyone who controls the app, including any web admin, should be treated as having root on the host.
```

- [ ] **Step 2: Replace lines 107-113**

```markdown
**Root equivalence:** `snapmanager` must be treated as root. The `sudo` grants
are a record of what the app uses, not a containment boundary. No shell is
granted by name, but root code execution is still reachable in several ways:

- `sudo cp` and `sudo chmod` have no argument limits, and `/etc` is in
  `ReadWritePaths=`, so a file can be placed in `/etc/sudoers.d/`.
- `sudo apt-get` accepts hooks such as `APT::Update::Pre-Invoke`.
- `sudo dpkg` runs arbitrary package maintainer scripts.
- `sudo make` and `sudo tar` are documented GTFOBins primitives.
- `snapmanager` can install files into `/etc/systemd/system` and start
  `snapcast-radio-*.service` or `snapclient-manager-*.service`.

Treat a compromise of this process, or of a web admin account, as a compromise
of the host.

**Generated units:** radio and snapclient units run as the unprivileged
`snapaudio` account (primary group `audio`), so `ffmpeg` and `snapclient` do not
process remote data as root. A radio unit's `ExecStartPre` keeps root through
systemd's `+` prefix, because it may need to recreate `/run/snapcast-manager`
before `snapmanager.service` starts; that line is generated and contains no
user-supplied text. Units with a custom `ExecStart` are not migrated, keep running
as root, and are logged at startup until `User=` is set manually.

**Raw editor:** the raw radio unit editor rejects changes to `ExecStart*`,
`ExecStop*`, `ExecReload`, `ExecCondition`, `User`, `Group`, `DynamicUser`,
`SupplementaryGroups`, `Environment*`, `PAMName` and `AmbientCapabilities`. This
prevents mistakes. It is not a security boundary, for the reasons above.
```

- [ ] **Step 3: Replace lines 191-201**

```markdown
3. **Therefore, these grants do not contain a compromised `snapmanager`
   process.** They are not the only route to root, as "Root equivalence" above
   explains: package management is one of several. Do not read the sudoers file
   as root containment of any kind.
```

- [ ] **Step 4: Add a real-hardware checklist item at the end of the file**

```markdown
15. Confirm a radio pipe and a snapclient instance work under `snapaudio`: audio
    plays end to end, `ps -o user= -C ffmpeg` and `ps -o user= -C snapclient`
    report `snapaudio`, and a reboot recreates the FIFO. Include a host running
    PipeWire or PulseAudio if snapclient targets it.
```

- [ ] **Step 5: Correct the sudoers comment**

Replace lines 89-94 of `scripts/sudoers.d/snapcast-manager`, from `# real containment. This file's actual, honest security property is:` through `# granted here, if it can also control what those tools are pointed at.`, with:

```
# real containment. This file does NOT contain a compromised snapmanager
# process: several grants below, including cp, chmod, apt-get, dpkg, make and
# tar, each reach root on their own. See SECURITY.md's "Root equivalence".
```

Keep every other comment line intact, and confirm the file still parses:

Run: `docker run --rm -v "$PWD/scripts/sudoers.d:/s:ro" debian:bookworm-slim sh -c 'apt-get update -qq && apt-get install -y -qq sudo >/dev/null && visudo -c -f /s/snapcast-manager'`
Expected: `/s/snapcast-manager: parsed OK`

- [ ] **Step 6: Final verification**

```bash
cd server && npm test
```

```bash
npm run lint
```

```bash
./scripts/check-no-shell-injection.sh
```

Expected: all three succeed. Compare lint warnings against a run on the base branch instead of relying on any earlier count.

- [ ] **Step 7: Commit**

```bash
git add SECURITY.md scripts/sudoers.d/snapcast-manager
git commit -m "docs(security): state that snapmanager is root-equivalent"
```

---

## Later phases

Each phase gets its own plan after the previous one merges, because its code depends on what is learned here.

| Plan | Scope | Must resolve first |
|---|---|---|
| Phase 2: foundation | Capabilities, `priv` helper, `UnitBackend`, sandbox drop-ins | Spike on real Debian packages: `mpd.socket` with `User=mpd`, effective `User=` of `snapserver` and `snapclient`, `/etc/snapserver.conf` as a symlink |
| Phase 3: `minimal` install | Installer prompt, ownership model, templates, client changes, negative integration tests | Phase 2 |
| Phase 4: updater | `snapcast-manager-update`, UI command, docs | Phase 3. Release 3 and 4 together |
| Phase 5: `full` narrowing | Move file operations to the helper, trim `sudoers` | Phase 2. Lowest priority |
