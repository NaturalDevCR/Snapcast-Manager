import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSnapclientInstanceBodySchema, updateSnapclientInstanceBodySchema } from './snapclientInstances';
import { unitText, escapeSpecifiers } from '../platform/unitFile';
import { SnapConfigParser } from '../utils/snapConfigParser';

test('a snapclient zone refuses a port out of range and a name with a line break', () => {
  const valid = { name: 'Kitchen', soundcard: 'hw:0,0' };
  const accepts = (extra: object) => createSnapclientInstanceBodySchema.safeParse({ ...valid, ...extra }).success;
  assert.equal(accepts({}), true);
  assert.equal(accepts({ port: 70000 }), false);
  assert.equal(accepts({ name: 'a\nExecStartPre=/bin/true' }), false);
  assert.equal(updateSnapclientInstanceBodySchema.safeParse({ port: 70000 }).success, false);
  assert.equal(updateSnapclientInstanceBodySchema.safeParse({}).success, true);
});

test('unit file text cannot add a line or a systemd specifier', () => {
  assert.equal(unitText('50% \\ loud\n[Service]'), '50%% / loud [Service]');
  assert.equal(escapeSpecifiers('http://x/a%20b'), 'http://x/a%%20b');
});

test('the config parser keeps digits that a number would lose', () => {
  const config = SnapConfigParser.parse('[stream]\nbuffer = 1000\ncodec = 007\nid = 12345678901234567890\n') as any;
  assert.deepEqual([config.stream.buffer, config.stream.codec, config.stream.id], [1000, '007', '12345678901234567890']);
});
