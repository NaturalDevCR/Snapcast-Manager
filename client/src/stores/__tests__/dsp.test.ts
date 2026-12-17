import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { openLevelStream, useDspStore, type LevelSource } from '../dsp';
import * as api from '../../utils/api';

class FakeSource implements LevelSource {
  listeners: Record<string, (e: MessageEvent) => void> = {};
  onerror: ((this: unknown, ev: Event) => unknown) | null = null;
  closed = false;
  url: string;
  constructor(url: string) {
    this.url = url;
  }
  addEventListener(type: string, l: (e: MessageEvent) => void) {
    this.listeners[type] = l;
  }
  close() {
    this.closed = true;
  }
  emit(type: string, data: unknown) {
    this.listeners[type]?.({ data: JSON.stringify(data) } as MessageEvent);
  }
}

describe('openLevelStream', () => {
  it('connects with a fresh ticket, forwards events, reconnects after an error and closes', async () => {
    vi.useFakeTimers();
    const sources: FakeSource[] = [];
    let n = 0;
    const onLevels = vi.fn();
    const onState = vi.fn();
    const close = openLevelStream(
      'zone 1',
      { onLevels, onState },
      {
        fetchTicket: async () => `t${++n}`,
        createSource: url => {
          const s = new FakeSource(url);
          sources.push(s);
          return s;
        },
        retryMs: 1000,
      },
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(sources[0]!.url).toBe('/api/dsp/instances/zone%201/levels?ticket=t1');
    sources[0]!.emit('levels', { capturePeak: [-3] });
    sources[0]!.emit('state', { running: true });
    expect(onLevels).toHaveBeenCalledWith({ capturePeak: [-3] });
    expect(onState).toHaveBeenCalledWith({ running: true });

    sources[0]!.onerror?.call(null, new Event('error'));
    expect(sources[0]!.closed).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(sources[1]!.url).toMatch(/ticket=t2$/);

    close();
    expect(sources[1]!.closed).toBe(true);
    await vi.advanceTimersByTimeAsync(5000);
    expect(sources).toHaveLength(2);
    vi.useRealTimers();
  });
});

describe('useDspStore', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.restoreAllMocks();
  });

  it('saves an instance with PUT and the full body', async () => {
    const spy = vi.spyOn(api, 'fetchApi').mockResolvedValue({ instanceId: 'x' });
    const store = useDspStore();
    await store.saveInstance('x', { enabled: true, settings: { samplerate: 48000 } as any });
    expect(spy).toHaveBeenCalledWith('/dsp/instances/x', {
      method: 'PUT',
      body: JSON.stringify({ enabled: true, settings: { samplerate: 48000 } }),
    });
  });

  it('keeps the last status when fetching it fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const spy = vi.spyOn(api, 'fetchApi').mockResolvedValueOnce({ installed: true });
    const store = useDspStore();
    await store.fetchStatus();
    spy.mockRejectedValueOnce(new Error('offline'));
    await store.fetchStatus();
    expect(store.status).toEqual({ installed: true });
  });

  it('refreshes the preset list after creating one and drops it on delete', async () => {
    const preset = { id: 'p1', name: 'Flat', settings: {}, createdAt: '' };
    vi.spyOn(api, 'fetchApi').mockImplementation(async (url: string, opts?: RequestInit) => {
      if (url === '/dsp/presets' && opts?.method === 'POST') return { preset };
      if (url === '/dsp/presets') return { presets: [preset] };
      return { ok: true };
    });
    const store = useDspStore();
    await store.createPreset('Flat', {} as any);
    expect(store.presets).toEqual([preset]);
    await store.deletePreset('p1');
    expect(store.presets).toEqual([]);
  });
});
