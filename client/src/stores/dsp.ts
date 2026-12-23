import { defineStore } from 'pinia';
import { ref } from 'vue';
import { fetchApi } from '../utils/api';
import { useSystemStore } from './system';
import type {
  DspActionName,
  DspInstanceView,
  DspLevels,
  DspLiveState,
  DspPreset,
  DspPresetSettings,
  DspSettings,
  DspStatus,
  ResponseResult,
  RewImportResult,
  UpdateDspInput,
} from '@shared/dsp';

export type { DspInstanceView, DspLevels, DspLiveState, DspPreset, DspSettings, DspStatus, ResponseResult };

/** Minimal EventSource surface, injectable for tests (jsdom has no EventSource). */
export interface LevelSource {
  addEventListener(type: string, listener: (event: MessageEvent) => void): void;
  close(): void;
  onerror: ((this: unknown, ev: Event) => unknown) | null;
}

export interface LevelStreamHandlers {
  onLevels: (levels: DspLevels) => void;
  onState: (state: DspLiveState) => void;
  onDspError?: (message: string) => void;
}

export interface LevelStreamDeps {
  createSource: (url: string) => LevelSource;
  fetchTicket: () => Promise<string>;
  retryMs: number;
}

const defaultLevelDeps: LevelStreamDeps = {
  createSource: url => new EventSource(url) as unknown as LevelSource,
  fetchTicket: async () => (await fetchApi<{ ticket: string }>('/auth/sse-ticket', { method: 'POST' })).ticket,
  retryMs: 3000,
};

/**
 * Opens the level meter stream of one zone (SSE with a single-use ticket, like
 * /api/events) and reconnects after errors. Returns a function that closes it.
 */
export function openLevelStream(
  instanceId: string,
  handlers: LevelStreamHandlers,
  deps: LevelStreamDeps = defaultLevelDeps,
): () => void {
  let closed = false;
  let source: LevelSource | null = null;
  let retry: ReturnType<typeof setTimeout> | null = null;

  const connect = async () => {
    if (closed) return;
    try {
      const ticket = await deps.fetchTicket();
      if (closed) return;
      source = deps.createSource(`/api/dsp/instances/${encodeURIComponent(instanceId)}/levels?ticket=${encodeURIComponent(ticket)}`);
      source.addEventListener('levels', e => handlers.onLevels(JSON.parse(e.data)));
      source.addEventListener('state', e => handlers.onState(JSON.parse(e.data)));
      source.addEventListener('dsp-error', e => handlers.onDspError?.(JSON.parse(e.data).message));
      source.onerror = () => {
        source?.close();
        source = null;
        schedule();
      };
    } catch {
      schedule();
    }
  };

  const schedule = () => {
    if (closed || retry) return;
    retry = setTimeout(() => {
      retry = null;
      void connect();
    }, deps.retryMs);
  };

  void connect();
  return () => {
    closed = true;
    if (retry) clearTimeout(retry);
    source?.close();
    source = null;
  };
}

export const useDspStore = defineStore('dsp', () => {
  const status = ref<DspStatus | null>(null);
  const presets = ref<DspPreset[]>([]);

  async function fetchStatus(): Promise<DspStatus | null> {
    try {
      status.value = await fetchApi<DspStatus>('/dsp/status');
    } catch (err) {
      console.error('Failed to fetch CamillaDSP status:', err);
    }
    return status.value;
  }

  async function install() {
    await useSystemStore().runJob('/dsp/install', null, 'Installing CamillaDSP...');
    await fetchStatus();
  }

  async function uninstall() {
    await useSystemStore().runJob('/dsp/uninstall', null, 'Removing CamillaDSP...');
    await fetchStatus();
  }

  function fetchInstance(id: string): Promise<DspInstanceView> {
    return fetchApi<DspInstanceView>(`/dsp/instances/${encodeURIComponent(id)}`);
  }

  function saveInstance(id: string, body: UpdateDspInput): Promise<DspInstanceView> {
    return fetchApi<DspInstanceView>(`/dsp/instances/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(body),
    });
  }

  /** Plays a draft on the running DSP without saving it. */
  async function previewInstance(id: string, settings: DspSettings, opts: { keepalive?: boolean } = {}): Promise<void> {
    await fetchApi(`/dsp/instances/${encodeURIComponent(id)}/preview`, {
      method: 'POST',
      body: JSON.stringify({ settings }),
      ...opts,
    });
  }

  function fetchLive(id: string): Promise<DspLiveState> {
    return fetchApi<DspLiveState>(`/dsp/instances/${encodeURIComponent(id)}/live`);
  }

  async function setVolume(id: string, db: number): Promise<void> {
    await fetchApi(`/dsp/instances/${encodeURIComponent(id)}/volume`, { method: 'POST', body: JSON.stringify({ db }) });
  }

  async function setMute(id: string, mute: boolean): Promise<void> {
    await fetchApi(`/dsp/instances/${encodeURIComponent(id)}/mute`, { method: 'POST', body: JSON.stringify({ mute }) });
  }

  async function control(id: string, action: DspActionName): Promise<void> {
    await fetchApi(`/dsp/instances/${encodeURIComponent(id)}/${action}`, { method: 'POST' });
  }

  async function fetchLogs(id: string): Promise<string> {
    return (await fetchApi<{ logs: string }>(`/dsp/instances/${encodeURIComponent(id)}/logs`)).logs;
  }

  function previewResponse(settings: DspSettings): Promise<ResponseResult> {
    return fetchApi<ResponseResult>('/dsp/response', { method: 'POST', body: JSON.stringify({ settings }) });
  }

  function importRew(text: string): Promise<RewImportResult> {
    return fetchApi<RewImportResult>('/dsp/import/rew', { method: 'POST', body: JSON.stringify({ text }) });
  }

  async function fetchPresets(): Promise<DspPreset[]> {
    presets.value = (await fetchApi<{ presets: DspPreset[] }>('/dsp/presets')).presets;
    return presets.value;
  }

  async function createPreset(name: string, settings: DspPresetSettings): Promise<DspPreset> {
    const { preset } = await fetchApi<{ preset: DspPreset }>('/dsp/presets', {
      method: 'POST',
      body: JSON.stringify({ name, settings }),
    });
    await fetchPresets();
    return preset;
  }

  async function updatePreset(id: string, name: string, settings: DspPresetSettings): Promise<DspPreset> {
    const { preset } = await fetchApi<{ preset: DspPreset }>(`/dsp/presets/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify({ name, settings }),
    });
    await fetchPresets();
    return preset;
  }

  async function deletePreset(id: string): Promise<void> {
    await fetchApi(`/dsp/presets/${encodeURIComponent(id)}`, { method: 'DELETE' });
    presets.value = presets.value.filter(p => p.id !== id);
  }

  return {
    status,
    presets,
    fetchStatus,
    install,
    uninstall,
    fetchInstance,
    saveInstance,
    previewInstance,
    fetchLive,
    setVolume,
    setMute,
    control,
    fetchLogs,
    previewResponse,
    importRew,
    fetchPresets,
    createPreset,
    updatePreset,
    deletePreset,
  };
});
