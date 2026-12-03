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
  assert.deepEqual(directiveValues(unit, 'ExecStart'), ['/bin/a  --flag']);
});

// Each input is parsed the way systemd parses it: User=root is a real directive.
test('directiveValues sees User after lines systemd does not continue', () => {
  const cases: [string, string][] = [
    ['comment with backslash does not continue', '# c \\\nUser=root\n'],
    ['semicolon comment with backslash does not continue', '; c \\\nUser=root\n'],
    ['escaped backslash does not continue', 'Description=c \\\\\nUser=root\n'],
    ['lone CR ends the line', 'Description=f\rUser=root\n'],
    ['NUL ends the line', 'Description=g\0User=root\n'],
    ['space after backslash does not continue', 'Description=j \\ \nUser=root\n'],
    ['empty line ends a continuation', 'Description=l \\\n\nUser=root\n'],
  ];
  for (const [name, content] of cases) {
    assert.deepEqual(directiveValues(content, 'User'), ['root'], name);
  }
});

test('directiveValues keeps User inside a continuation that a comment does not end', () => {
  const unit = 'Description=b \\\n# inner\nUser=root\n';
  assert.deepEqual(directiveValues(unit, 'User'), []);
});

test('directiveValues treats a CRLF continuation as a continuation', () => {
  const unit = 'Description=i \\\r\nUser=root\n';
  assert.deepEqual(directiveValues(unit, 'User'), []);
});

test('a comment with a trailing backslash cannot hide a User change', () => {
  const base = BASELINE.replace('User=snapaudio\n', '');
  const edited = `${base}# c \\\nUser=root\n`;
  assert.throws(() => assertProtectedDirectivesUnchanged(edited, base), /User/);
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
