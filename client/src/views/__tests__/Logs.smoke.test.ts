import { describe, expect, it, vi } from 'vitest';
import { nextTick } from 'vue';
import Logs from '../Logs.vue';
import { mountSmokeTest } from '../../test/mountView';
import { useUIStore } from '../../stores/ui';

describe('Logs.vue', () => {
  it('mounts without throwing', async () => {
    const wrapper = await mountSmokeTest(Logs, '/logs');
    expect(wrapper.exists()).toBe(true);
  });

  it('renders English copy by default (i18n)', async () => {
    const wrapper = await mountSmokeTest(Logs, '/logs');
    expect(wrapper.text()).toContain('System Logs');
    expect(wrapper.text()).toContain('Real-time surveillance of your services.');
    expect(wrapper.text()).toContain('Sync Now');
    expect(wrapper.text()).toContain('Console Output');
  });

  it('renders Spanish copy when useUIStore().locale is "es" (i18n)', async () => {
    const wrapper = await mountSmokeTest(Logs, '/logs');
    useUIStore().setLocale('es');
    await nextTick();

    expect(wrapper.text()).toContain('Registros del Sistema');
    expect(wrapper.text()).toContain('Supervisión en tiempo real de tus servicios.');
    expect(wrapper.text()).toContain('Sincronizar Ahora');
    expect(wrapper.text()).toContain('Salida de Consola');
  });
});

describe('Logs.vue snapclient instance logs', () => {
  // Task 8 switched new instance ids from `inst-<timestamp>` to
  // randomUUID(). The view used to recognise an instance only by the
  // `snapclient-inst-` prefix, so a UUID instance was sent to
  // /system/logs/snapclient-<uuid> (400) and showed "Failed to fetch logs".
  it.each([
    ['UUID id', '270793a5-c88a-4baf-a7aa-3939dc9e5f4e'],
    ['legacy inst- id', 'inst-1700000000000'],
  ])('fetches logs from the instance endpoint for a %s', async (_label, id) => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      const body = url.endsWith('/snapclient-instances')
        ? { instances: [{ id, name: 'Spa 4', status: 'active' }] }
        : { logs: 'instance log line' };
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

    const wrapper = await mountSmokeTest(Logs, '/logs?filter=snapclient');
    const urls = fetchMock.mock.calls.map(([u]) => String(u));

    expect(urls.some((u) => u.endsWith(`/snapclient-instances/${id}/logs`))).toBe(true);
    expect(urls.some((u) => u.includes('/system/logs/'))).toBe(false);
    expect(wrapper.text()).toContain('instance log line');
  });
});

describe('Logs.vue on a client-only install', () => {
  function stubApi(mode: 'client' | 'both') {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      const body = url.endsWith('/api/status')
        ? { status: 'online', mode }
        : url.endsWith('/snapclient-instances')
          ? { instances: [] }
          : { logs: 'some log line' };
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

  // No snapserver or shairport-sync runs on a client-only install, so
  // their log buttons only lead to empty or failing journals.
  it('hides the Snapserver and AirPlay buttons and opens Manager logs', async () => {
    const fetchMock = stubApi('client');
    const wrapper = await mountSmokeTest(Logs, '/logs?filter=snapclient');
    const labels = wrapper.findAll('button').map((b) => b.text());

    expect(labels.some((l) => l.includes('Snapserver'))).toBe(false);
    expect(labels.some((l) => l.includes('AirPlay'))).toBe(false);
    expect(labels.some((l) => l.includes('Manager'))).toBe(true);

    const urls = fetchMock.mock.calls.map(([u]) => String(u));
    expect(urls.some((u) => u.endsWith('/system/logs/snapserver'))).toBe(false);
    expect(urls.some((u) => u.endsWith('/system/logs/snapmanager'))).toBe(true);
  });

  it('keeps the Snapserver and AirPlay buttons in both mode', async () => {
    stubApi('both');
    const wrapper = await mountSmokeTest(Logs, '/logs');
    const labels = wrapper.findAll('button').map((b) => b.text());

    expect(labels.some((l) => l.includes('Snapserver'))).toBe(true);
    expect(labels.some((l) => l.includes('AirPlay'))).toBe(true);
  });
});
