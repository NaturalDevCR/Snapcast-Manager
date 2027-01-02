import { defineStore } from 'pinia';
import { ref } from 'vue';
import type { SnapcastGetStatusResult } from '@shared/snapcast';
import { fetchApi } from '../utils/api';
import { useUIStore } from './ui';

export type { SnapcastClient, SnapcastGroup, SnapcastStream } from '@shared/snapcast';

export const useSnapcastStore = defineStore('snapcast', () => {
  const status = ref<SnapcastGetStatusResult['server'] | null>(null);
  const loading = ref(false);
  const error = ref('');

  async function fetchStatus() {
    loading.value = true;
    error.value = '';
    try {
      const data = await fetchApi('/snapcast/status');
      if (data && data.status) {
          status.value = data.status.server;
      }
    } catch (err: any) {
      console.error('Failed to fetch snapcast status:', err);
      error.value = err.message;
      status.value = null;
    } finally {
      loading.value = false;
    }
  }

  /**
   * Sends one change and reads the result back, whether it worked or not: a
   * control the user already moved must not keep showing a value snapserver
   * refused. Returns whether it worked.
   */
  async function change(path: string, options: { method?: string; body?: unknown }): Promise<boolean> {
    let failure = '';
    try {
      await fetchApi(`/snapcast/${path}`, {
        method: options.method ?? 'POST',
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
      });
    } catch (err: any) {
      console.error(`Snapcast change failed (${path}):`, err);
      failure = err.message;
      useUIStore().showToast(failure, 'error');
    }
    await fetchStatus();
    if (failure) error.value = failure;
    return !failure;
  }

  // Ids go through encodeURIComponent: snapclient's second instance on a
  // machine is "<host>#2", and everything after a bare "#" never leaves the browser.
  const group = (id: string) => `group/${encodeURIComponent(id)}`;
  const client = (id: string) => `client/${encodeURIComponent(id)}`;

  return {
    status,
    loading,
    error,
    fetchStatus,
    setGroupStream: (groupId: string, streamId: string) => change(`${group(groupId)}/stream`, { body: { stream_id: streamId } }),
    setGroupMute: (groupId: string, muted: boolean) => change(`${group(groupId)}/muted`, { body: { muted } }),
    setGroupName: (groupId: string, name: string) => change(`${group(groupId)}/name`, { body: { name } }),
    setClientVolume: (clientId: string, volume: { percent: number; muted: boolean }) =>
      change(`${client(clientId)}/volume`, { body: { volume } }),
    setClientName: (clientId: string, name: string) => change(`${client(clientId)}/name`, { body: { name } }),
    setClientLatency: (clientId: string, latency: number) => change(`${client(clientId)}/latency`, { body: { latency } }),
    /** `null` takes the client out into a zone of its own. */
    moveClient: (clientId: string, groupId: string | null) => change(`${client(clientId)}/group`, { body: { group_id: groupId } }),
    deleteClient: (clientId: string) => change(client(clientId), { method: 'DELETE' }),
  };
});
