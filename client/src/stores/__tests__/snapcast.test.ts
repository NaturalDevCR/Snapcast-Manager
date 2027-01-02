import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { useSnapcastStore } from '../snapcast';
import { useUIStore } from '../ui';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const live = { server: { version: '0.31.0' }, groups: [{ id: 'g1', name: '', stream_id: 'a', muted: false, clients: [] }], streams: [] };

function stubFetch(write: () => Response) {
  const fetchMock = vi.fn(async (url: string, _init?: RequestInit) =>
    url.endsWith('/snapcast/status') ? json({ status: { server: live } }) : write()
  );
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

describe('snapcast store', () => {
  beforeEach(() => setActivePinia(createPinia()));

  it('sends an id with "#" whole', async () => {
    const fetchMock = stubFetch(() => json({ success: true }));
    await useSnapcastStore().setClientLatency('host#2', 120);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('/api/snapcast/client/host%232/latency');
    expect(init?.body).toBe('{"latency":120}');
  });

  it('puts the real state back and says why when a change is refused', async () => {
    stubFetch(() => json({ error: 'Group not found' }, 500));
    const store = useSnapcastStore();
    store.status = { ...live, groups: [{ ...live.groups[0]!, stream_id: 'optimistic' }] };

    expect(await store.setGroupStream('g1', 'optimistic')).toBe(false);

    expect(store.status!.groups[0]!.stream_id).toBe('a');
    expect(store.error).toBe('Group not found');
    expect(useUIStore().toasts.map((t) => t.message)).toEqual(['Group not found']);
  });
});
