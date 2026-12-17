// The release workflow copies server/scripts one file at a time. A script
// left out is missing on every installed system, and units that run it fail
// to start after an update.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'fs';
import * as path from 'path';

const SCRIPTS_DIR = path.join(__dirname, '../scripts');
const WORKFLOW = path.join(__dirname, '../../.github/workflows/release.yml');

test('the release package carries every server script, executable', () => {
  const workflow = readFileSync(WORKFLOW, 'utf8');
  for (const name of readdirSync(SCRIPTS_DIR).filter(f => f.endsWith('.sh'))) {
    assert.ok(workflow.includes(`cp ../server/scripts/${name} server/scripts/${name}`), `${name} is not copied`);
    assert.ok(workflow.includes(`chmod +x server/scripts/${name}`), `${name} is not made executable`);
  }
});
