import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

// The guard must know the install mode before it lets a page render, so a
// client-only install never paints the server dashboard (and its menus)
// on the way to /client.
function stubApi(mode: 'client' | 'server' | 'both') {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    const body = url.endsWith('/auth/setup-status')
      ? { isInitialized: true }
      : url.endsWith('/api/status')
        ? { status: 'online', mode }
        : {};
    return {
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: { get: () => 'application/json' },
      json: async () => body,
      text: async () => JSON.stringify(body),
    } as unknown as Response;
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

async function freshRouter() {
  vi.resetModules();
  setActivePinia(createPinia());
  return (await import('../index')).default;
}

describe('router client-mode guard', () => {
  beforeEach(() => {
    localStorage.setItem('token', 'test-token');
  });

  it('sends / straight to /client on a client-only install', async () => {
    stubApi('client');
    const router = await freshRouter();
    await router.push('/');
    expect(router.currentRoute.value.fullPath).toBe('/client');
  });

  it('opens /logs on the snapclient view on a client-only install', async () => {
    stubApi('client');
    const router = await freshRouter();
    await router.push('/logs');
    expect(router.currentRoute.value.fullPath).toBe('/logs?filter=snapclient');
  });

  it('leaves server pages alone in both mode', async () => {
    stubApi('both');
    const router = await freshRouter();
    await router.push('/routing');
    expect(router.currentRoute.value.fullPath).toBe('/routing');
  });

  it('asks for the mode only once across navigations', async () => {
    const fetchMock = stubApi('client');
    const router = await freshRouter();
    await router.push('/');
    await router.push('/security');
    const statusCalls = fetchMock.mock.calls.filter(([u]) => String(u).endsWith('/api/status'));
    expect(statusCalls).toHaveLength(1);
  });
});
