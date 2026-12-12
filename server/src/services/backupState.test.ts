import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseZones } from './backupState';

test('parseZones() names each client by its configured name, then hostname, then id', () => {
  const zones = parseZones([
    {
      id: 'g1',
      name: '',
      stream_id: 'radio',
      muted: false,
      clients: [
        { id: 'aa', config: { name: 'Lobby', volume: { percent: 40, muted: true } }, host: { name: 'pi', ip: '::ffff:10.0.0.2' } },
        { id: 'bb', config: { name: '' }, host: { name: 'patio-pi' } },
        { id: 'cc' },
      ],
    },
  ]);
  assert.equal(zones[0].stream, 'radio');
  assert.deepEqual(zones[0].clients.map(c => c.name), ['Lobby', 'patio-pi', 'cc']);
  assert.deepEqual(zones[0].clients[0], { id: 'aa', name: 'Lobby', ip: '10.0.0.2', volume: 40, muted: true });
  assert.equal(zones[0].clients[1].volume, null);
});

test('parseZones() returns no zones for anything that is not a list of groups', () => {
  assert.deepEqual(parseZones(undefined), []);
  assert.deepEqual(parseZones({}), []);
});
