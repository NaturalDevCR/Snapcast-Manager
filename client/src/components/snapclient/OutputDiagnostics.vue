<script setup lang="ts">
// Read-only: which ALSA PCM each zone uses now and who has it open.
import { useI18n } from 'vue-i18n';
import type { ZoneDiagnosis, ZoneWarning } from '../../stores/snapclientInstances';

defineProps<{ zones: ZoneDiagnosis[]; loading: boolean; error: string }>();
const emit = defineEmits<{ refresh: []; tone: [id: string] }>();
const { t } = useI18n({ useScope: 'global' });

const STATE_LABEL: Record<ZoneDiagnosis['state'], string> = {
  playing: 'clientDashboard.diagStatePlaying',
  idle: 'clientDashboard.diagStateIdle',
  stopped: 'clientDashboard.diagStateStopped',
  missing: 'clientDashboard.diagStateMissing',
  unverifiable: 'clientDashboard.diagStateUnverifiable',
};

const STATE_CLASS: Record<ZoneDiagnosis['state'], string> = {
  playing: 'text-success bg-success/10 border-success/20',
  idle: 'text-text-muted bg-inset border-line',
  stopped: 'text-text-muted bg-inset border-line',
  missing: 'text-danger bg-danger/10 border-danger/20',
  unverifiable: 'text-warning bg-warning/10 border-warning/20',
};

function streamText(z: ZoneDiagnosis): string {
  if (!z.stream) return '—';
  const parts = [
    z.stream.format,
    z.stream.rate ? `${z.stream.rate} Hz` : null,
    z.stream.channels ? `${z.stream.channels} ch` : null,
  ].filter(Boolean);
  return parts.length ? parts.join(' · ') : '—';
}

function holderText(z: ZoneDiagnosis): string {
  if (!z.holder) return t('clientDashboard.diagFree');
  const who = z.holder.process ?? '?';
  return z.holder.pid === null ? who : `${who} (PID ${z.holder.pid})`;
}

function warningText(w: ZoneWarning): string {
  switch (w.kind) {
    case 'shared-pcm':
      return t('clientDashboard.diagSharedPcm', { pcm: w.pcm, others: w.others.map(o => o.name).join(', ') });
    case 'foreign-holder':
      return w.instanceName
        ? t('clientDashboard.diagHeldByZone', { zone: w.instanceName, pid: w.pid })
        : t('clientDashboard.diagHeldByProcess', { process: w.process ?? '?', pid: w.pid });
    case 'duplicate-client':
      return t('clientDashboard.diagDuplicateClient', {
        hostId: w.hostId,
        instance: w.instanceNum,
        server: w.server,
        others: w.others.map(o => o.name).join(', '),
      });
  }
}
</script>

<template>
  <div class="space-y-3">
    <div class="flex justify-end">
      <button
        type="button"
        data-test="diag-refresh"
        class="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border border-line bg-brand-surface text-xs font-semibold text-text-main hover:bg-line disabled:opacity-50"
        :disabled="loading"
        @click="emit('refresh')"
      >
        <span class="material-symbols-outlined text-[0.95rem]" :class="loading ? 'animate-spin' : ''" aria-hidden="true">refresh</span>
        {{ t('clientDashboard.diagRefresh') }}
      </button>
    </div>

    <p v-if="error" class="text-xs text-danger" role="alert">{{ t('clientDashboard.diagLoadFailed', { error }) }}</p>
    <p v-else-if="zones.length === 0" class="text-xs text-text-muted">{{ t('clientDashboard.diagNoZones') }}</p>

    <div v-for="z in zones" :key="z.id" class="p-3 rounded-xl bg-inset border border-line space-y-2">
      <div class="flex items-center justify-between gap-2">
        <p class="text-sm font-bold text-text-main truncate">{{ z.name }}</p>
        <div class="flex items-center gap-2">
          <span class="px-1.5 py-0.5 rounded border text-[10px] font-semibold" :class="STATE_CLASS[z.state]">{{ t(STATE_LABEL[z.state]) }}</span>
          <button
            type="button"
            data-test="diag-tone"
            class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md border border-line text-[10px] font-semibold text-text-main hover:bg-line"
            @click="emit('tone', z.id)"
          >
            <span class="material-symbols-outlined text-[0.85rem]" aria-hidden="true">graphic_eq</span>
            {{ t('clientDashboard.testTone') }}
          </button>
        </div>
      </div>

      <dl class="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-[11px]">
        <dt class="text-text-muted">{{ t('clientDashboard.diagSavedOutput') }}</dt>
        <dd class="font-mono text-text-main break-all">
          <span v-if="z.outputPort" class="font-sans font-semibold">{{ z.outputPort }} · </span>{{ z.savedOutput }}<span v-if="z.outputDev !== null"> · PCM {{ z.outputDev }}</span>
        </dd>
        <dt class="text-text-muted">{{ t('clientDashboard.diagPcm') }}</dt>
        <dd class="font-mono text-text-main">{{ z.pcm ?? '—' }}</dd>
        <dt class="text-text-muted">{{ t('clientDashboard.diagSnapclientPid') }}</dt>
        <dd class="font-mono text-text-main">{{ z.snapclientPid ?? t('clientDashboard.diagNotRunning') }}</dd>
        <dt class="text-text-muted">{{ t('clientDashboard.diagHolder') }}</dt>
        <dd class="font-mono text-text-main">{{ holderText(z) }}</dd>
        <dt class="text-text-muted">{{ t('clientDashboard.diagStream') }}</dt>
        <dd class="font-mono text-text-main">{{ streamText(z) }}</dd>
      </dl>

      <ul v-if="z.warnings.length" class="space-y-1">
        <li
          v-for="(w, i) in z.warnings"
          :key="i"
          class="flex items-start gap-1.5 px-2 py-1 rounded-md bg-warning/10 border border-warning/20 text-warning text-[11px]"
        >
          <span class="material-symbols-outlined text-[0.9rem]" aria-hidden="true">warning</span>
          <span data-test="diag-warning">{{ warningText(w) }}</span>
        </li>
      </ul>
    </div>
  </div>
</template>
