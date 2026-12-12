<script setup lang="ts">
// The zones each backup holds, next to what snapserver has now, and a way to
// put only those back.
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { fetchApi } from '../../utils/api';
import { useUIStore } from '../../stores/ui';
import ConfirmDialog from '../ConfirmDialog.vue';

interface ZoneClient { id: string; name: string; ip: string; volume: number | null; muted: boolean; }
interface Zone { id: string; name: string; stream: string; muted: boolean; clients: ZoneClient[]; }
interface HistoryEntry {
  name: string;
  type: 'pre-update' | 'scheduled';
  mtime: string;
  zones: Zone[] | null;
  instances: string[] | null;
}

const { t } = useI18n({ useScope: 'global' });
const uiStore = useUIStore();

const entries = ref<HistoryEntry[] | null>(null);
const current = ref<Zone[] | null>(null);
const loading = ref(false);
const restoring = ref(false);
const pending = ref<HistoryEntry | null>(null);
const showConfirm = ref(false);

const clientKey = (c: ZoneClient) => `${c.id}\n${c.name}`;
const currentClients = computed(() =>
  current.value ? new Set(current.value.flatMap(z => z.clients).map(clientKey)) : null,
);
const isMissing = (c: ZoneClient) => currentClients.value !== null && !currentClients.value.has(clientKey(c));
const zoneLabel = (z: Zone) => z.name || z.clients.map(c => c.name).join(', ') || z.id;
const clientCount = (zones: Zone[]) => zones.reduce((n, z) => n + z.clients.length, 0);

async function load() {
  loading.value = true;
  try {
    const data = await fetchApi('/system/backups/history');
    current.value = data.current;
    entries.value = data.backups;
  } catch (e: any) {
    uiStore.showToast(t('tools.failedToLoadHistory') + e.message, 'error');
  } finally {
    loading.value = false;
  }
}

function confirmRestore(entry: HistoryEntry) {
  pending.value = entry;
  showConfirm.value = true;
}

async function restore() {
  const entry = pending.value;
  if (!entry) return;
  restoring.value = true;
  try {
    const result = await fetchApi('/system/backups/restore-zones', {
      method: 'POST',
      body: JSON.stringify({ name: entry.name }),
    });
    uiStore.showToast(
      t(result.snapserverRestarted ? 'tools.zonesRestored' : 'tools.zonesRestoredStopped'),
      'success',
      8000,
    );
    await load();
  } catch (e: any) {
    uiStore.showToast(t('tools.failedToRestoreZones') + e.message, 'error');
  } finally {
    restoring.value = false;
  }
}
</script>

<template>
  <div class="bg-brand-surface/80 border border-line rounded-2xl shadow-sm overflow-hidden">
    <div class="px-6 py-4 border-b border-line bg-inset flex items-center justify-between">
      <div class="flex items-center space-x-3">
        <span class="material-symbols-outlined text-text-muted text-[1.2rem]">history</span>
        <span class="text-sm font-semibold text-text-main">{{ t('tools.zoneHistory') }}</span>
      </div>
      <button data-test="load-history" @click="load" :disabled="loading"
        class="inline-flex items-center px-3 py-1.5 text-xs font-semibold text-brand-primary hover:bg-brand-primary/10 rounded-xl transition-all disabled:opacity-50">
        <span class="material-symbols-outlined text-[1rem] mr-1" :class="{ 'animate-spin': loading }">sync</span>
        {{ entries ? t('tools.reload') : t('tools.loadHistory') }}
      </button>
    </div>
    <div class="p-4 space-y-2">
      <p class="text-xs text-text-muted leading-relaxed">{{ t('tools.zoneHistoryDescription') }}</p>
      <p v-if="entries && !current" class="text-xs text-warning">{{ t('tools.currentZonesUnavailable') }}</p>
      <p v-if="entries && entries.length === 0" class="py-6 text-center text-sm text-text-muted">{{ t('tools.noBackupsYet') }}</p>

      <details v-for="entry in entries ?? []" :key="entry.name" class="border border-line rounded-xl">
        <summary class="cursor-pointer px-4 py-3 flex flex-wrap items-center gap-x-3 gap-y-1">
          <span class="text-sm font-semibold text-text-main">{{ new Date(entry.mtime).toLocaleString() }}</span>
          <span class="px-1.5 py-0.5 rounded text-[10px] font-semibold uppercase tracking-wider"
            :class="entry.type === 'scheduled' ? 'bg-brand-primary/20 text-brand-primary' : 'bg-inset text-text-muted'">
            {{ entry.type === 'scheduled' ? t('tools.backupTypeScheduled') : t('tools.backupTypePreUpdate') }}
          </span>
          <span class="text-xs text-text-muted">
            <template v-if="entry.zones">
              {{ t('tools.zoneSummary', { zones: entry.zones.length, clients: clientCount(entry.zones) }) }}
            </template>
            <template v-else>{{ t('tools.noSnapserverState') }}</template>
            <template v-if="entry.instances"> · {{ t('tools.instanceSummary', { count: entry.instances.length }) }}</template>
          </span>
        </summary>

        <div class="px-4 pb-4 space-y-3">
          <p class="text-[10px] font-mono text-text-muted break-all">{{ entry.name }}</p>
          <div v-if="entry.zones && entry.zones.length" class="grid grid-cols-1 md:grid-cols-2 gap-2">
            <div v-for="zone in entry.zones" :key="zone.id" class="bg-inset rounded-xl p-3">
              <p class="text-xs font-semibold text-text-main">{{ zoneLabel(zone) }}</p>
              <p class="text-[10px] text-text-muted mb-2">
                {{ zone.stream }}<template v-if="zone.muted"> · {{ t('tools.muted') }}</template>
              </p>
              <ul class="space-y-1">
                <li v-for="client in zone.clients" :key="client.id"
                  :data-test="isMissing(client) ? 'client-missing' : undefined"
                  class="flex flex-wrap items-center gap-x-2 text-xs"
                  :class="isMissing(client) ? 'text-warning' : 'text-text-main'">
                  <span>{{ client.name }}</span>
                  <span class="text-[10px] text-text-muted">
                    {{ client.ip }}<template v-if="client.volume !== null"> · {{ client.volume }}%</template><template v-if="client.muted"> · {{ t('tools.muted') }}</template>
                  </span>
                  <span v-if="isMissing(client)" class="text-[10px] font-semibold uppercase">{{ t('tools.notThereNow') }}</span>
                </li>
              </ul>
            </div>
          </div>
          <p v-if="entry.instances && entry.instances.length" class="text-xs text-text-muted">
            <span class="font-semibold">{{ t('tools.localInstances') }}:</span> {{ entry.instances.join(', ') }}
          </p>
          <button v-if="entry.zones && entry.zones.length" data-test="restore-zones"
            @click="confirmRestore(entry)" :disabled="restoring"
            class="inline-flex items-center px-3 py-1.5 text-xs font-semibold text-warning hover:bg-warning/10 border border-warning/20 rounded-xl transition-all disabled:opacity-50">
            <span class="material-symbols-outlined text-[1rem] mr-1">restore</span>
            {{ t('tools.restoreZones') }}
          </button>
        </div>
      </details>
    </div>

    <ConfirmDialog
      v-model="showConfirm"
      :title="t('tools.restoreZonesDialogTitle')"
      :message="t('tools.restoreZonesDialogMessage', { date: pending ? new Date(pending.mtime).toLocaleString() : '' })"
      :confirm-text="t('tools.restoreZones')"
      :cancel-text="t('tools.cancel')"
      @confirm="restore"
    />
  </div>
</template>
