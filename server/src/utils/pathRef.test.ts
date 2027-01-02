import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mentionsPath } from './pathRef';
import { safeDecodeURIComponent } from './uri';

const ROCK = '/run/snapcast-manager/snapfifo_rock';

test('mentionsPath() matches a path ended by a quote, a query, a space or the end of the text', () => {
  for (const text of [`path "${ROCK}"`, `pipe://${ROCK}?name=Rock`, `cat > ${ROCK}'`, `test -p ${ROCK} ||`, ROCK]) {
    assert.equal(mentionsPath(text, ROCK), true, text);
  }
});

test('mentionsPath() does not match a longer path with the same prefix', () => {
  for (const text of [`path "${ROCK}_2"`, `pipe://${ROCK}s?name=Rocks`, `${ROCK}-b`, `${ROCK}/x`]) {
    assert.equal(mentionsPath(text, ROCK), false, text);
  }
});

test('mentionsPath() finds the exact path after a longer one on the same line', () => {
  assert.equal(mentionsPath(`${ROCK}_2 ${ROCK}`, ROCK), true);
});

test('safeDecodeURIComponent() decodes, and returns malformed input unchanged', () => {
  assert.equal(safeDecodeURIComponent('Caf%C3%A9'), 'Café');
  assert.equal(safeDecodeURIComponent('100% Jazz'), '100% Jazz');
});
