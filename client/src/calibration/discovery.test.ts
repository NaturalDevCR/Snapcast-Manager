import { it, expect } from 'vitest';
import { choices, recommendation } from './discovery';
import type { ManagerDirectory } from '@shared/managerDiscovery';
const directory: ManagerDirectory = {
  available: true,
  local: ['192.168.1.15'],
  clients: [],
  managers: [
    { name: 'studio', ip: '192.168.1.3', port: 8443, mode: 'both' },
    { name: 'snapserver', ip: '192.168.1.7', port: 4444, mode: 'server' },
    { name: 'subs', ip: '192.168.1.22', port: 3443, mode: 'client' },
  ],
};
it('matches a configured host by address or local name, including custom HTTPS ports', () => {
  for (const host of ['192.168.1.7', 'Snapserver.local', 'snapserver']) {
    const items = choices(directory, [host, host], true, 'laptop');
    expect(items).toHaveLength(2);
    expect(recommendation(items)).toBe('https://192.168.1.7:4444');
  }
});
it('offers the authorized subwoofer host and excludes this machine even behind a proxy', () => {
  const items = choices(directory, ['192.168.1.15', '192.168.1.22'], false, 'proxy.local');
  expect(items.map((i) => i.name)).toEqual(['subs', 'studio']);
  expect(recommendation(items)).toBe('https://192.168.1.22:3443');
});
it('does not guess between servers or use public or injected origins', () => {
  expect(recommendation(choices(directory, [], true, 'laptop'))).toBe('');
  const items = choices(
    { ...directory, managers: [] },
    [
      '127.0.0.1',
      '192.168.1.15',
      '10.0.0.10',
      '172.16.1.26',
      '10.0.0.11@evil.test',
      'localhost',
      '1.1.1.1',
    ],
    true,
    'laptop',
  );
  expect(items.map((item) => item.origin)).toEqual([
    'https://10.0.0.10:3443',
    'https://172.16.1.26:3443',
  ]);
  expect(items.every((item) => !item.detected)).toBe(true);
  expect(recommendation(items)).toBe('');
});
