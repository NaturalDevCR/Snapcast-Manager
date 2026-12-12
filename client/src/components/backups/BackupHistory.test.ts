import { afterEach, describe, expect, it, vi } from 'vitest';
import { flushPromises } from '@vue/test-utils';
import BackupHistory from './BackupHistory.vue';
import { mountSmokeTest } from '../../test/mountView';

const zone = (name: string, clients: string[]) => ({
  id: name, name, stream: 'radio', muted: false,
  clients: clients.map(c => ({ id: c, name: c, ip: '10.0.0.2', volume: 55, muted: false })),
});

const history = {
  current: [zone('', ['aa'])],
  backups: [
    { name: 'scheduled-20261210-020000.tar.gz', type: 'scheduled', mtime: '2026-12-10T02:00:00Z',
      zones: [zone('Lobby', ['aa', 'Patio'])], instances: ['Zona 1'] },
    { name: 'pre-mpd-20261201-020000.tar.gz', type: 'pre-update', mtime: '2026-12-01T02:00:00Z',
      zones: null, instances: null },
  ],
};

function stubApi() {
  const fetchMock = vi.fn(async (url: string, _options?: RequestInit) => new Response(
    JSON.stringify(url.endsWith('/history') ? history : { zones: 1, snapserverRestarted: true }),
    { headers: { 'Content-Type': 'application/json' } },
  ));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

async function mountLoaded() {
  const fetchMock = stubApi();
  const wrapper = await mountSmokeTest(BackupHistory, '/tools');
  await wrapper.get('[data-test="load-history"]').trigger('click');
  await flushPromises();
  return { wrapper, fetchMock };
}

describe('BackupHistory', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('lists the zones, clients and instances of each backup', async () => {
    const { wrapper } = await mountLoaded();
    const text = wrapper.text();
    expect(text).toContain('Lobby');
    expect(text).toContain('Patio');
    expect(text).toContain('Zona 1');
    expect(text).toContain('No snapserver state in this backup');
  });

  it('marks only the clients that are not there now', async () => {
    const { wrapper } = await mountLoaded();
    expect(wrapper.findAll('[data-test="client-missing"]').map(c => c.text())).toEqual([
      expect.stringContaining('Patio'),
    ]);
  });

  it('offers to restore zones only where there are some, and posts after confirming', async () => {
    const { wrapper, fetchMock } = await mountLoaded();
    const buttons = wrapper.findAll('[data-test="restore-zones"]');
    expect(buttons).toHaveLength(1);
    await buttons[0]!.trigger('click');
    wrapper.findComponent({ name: 'ConfirmDialog' }).vm.$emit('confirm');
    await flushPromises();
    const post = fetchMock.mock.calls.find(c => String(c[0]).endsWith('/restore-zones'))!;
    expect(JSON.parse(post[1]!.body as string)).toEqual({ name: 'scheduled-20261210-020000.tar.gz' });
  });
});
