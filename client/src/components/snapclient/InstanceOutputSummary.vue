<script setup lang="ts">
// The saved output of an instance and what its last start actually used.
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import type { SnapclientInstance } from '../../stores/snapclientInstances';

const props = defineProps<{ instance: SnapclientInstance }>();
const emit = defineEmits<{ tone: [] }>();
const { t } = useI18n({ useScope: 'global' });

const lastStartText = computed(() => {
  const s = props.instance.lastStart;
  if (!props.instance.outputPath) return null;
  if (!s) return t('clientDashboard.lastStartNever');
  const time = s.at ? new Date(s.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
  switch (s.status) {
    case 'running':
    case 'exited':
      return t('clientDashboard.lastStartPcm', { pcm: s.pcm ?? '?', time });
    case 'missing':
      return t('clientDashboard.lastStartMissing', { port: s.port });
    case 'not-playback':
      return t('clientDashboard.lastStartNotPlayback', { dev: s.dev ?? '?', port: s.port });
    case 'lost':
      return t('clientDashboard.lastStartLost', { port: s.port });
    default:
      return t('clientDashboard.lastStartInvalid', { port: s.port });
  }
});

const lastStartProblem = computed(() => {
  const status = props.instance.lastStart?.status;
  return !!status && status !== 'running' && status !== 'exited';
});
</script>

<template>
  <div class="p-2.5 rounded-xl bg-inset border border-line space-y-1.5">
    <div class="flex items-center justify-between gap-2">
      <span class="text-[10px] font-bold text-text-muted uppercase tracking-wider">{{ t('clientDashboard.audioOutput') }}</span>
      <button
        type="button"
        data-test="instance-tone"
        class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md border border-line text-[10px] font-semibold text-text-main hover:bg-line"
        @click="emit('tone')"
      >
        <span class="material-symbols-outlined text-[0.85rem]" aria-hidden="true">graphic_eq</span>
        {{ t('clientDashboard.testTone') }}
      </button>
    </div>

    <span
      v-if="instance.outputMode && instance.outputMode !== 'stereo'"
      data-test="output-mode-badge"
      class="block w-fit px-1.5 py-0.5 rounded bg-brand-primary/10 border border-brand-primary/20 text-brand-primary text-[10px] font-semibold"
    >{{ t('clientDashboard.outputMode') }}: {{ t(instance.outputMode === 'mono' ? 'clientDashboard.outputModeMono' : 'clientDashboard.outputModeBalanced') }}</span>

    <template v-if="instance.outputPath">
      <p class="text-xs font-semibold text-text-main">{{ t('clientDashboard.outputPort') }}: {{ instance.outputPort }}</p>
      <p class="text-[10px] font-mono text-text-muted break-all">{{ instance.outputPath }} · PCM {{ instance.outputDev }}</p>
      <p class="text-[11px]" :class="lastStartProblem ? 'text-danger' : 'text-text-muted'">
        <span class="font-semibold">{{ t('clientDashboard.lastStart') }}:</span>
        <span class="font-mono"> {{ lastStartText }}</span>
      </p>
    </template>
    <template v-else>
      <span class="text-[11px] font-mono text-brand-primary break-all">{{ instance.soundcard }}</span>
      <span class="block w-fit px-1.5 py-0.5 rounded bg-warning/10 border border-warning/20 text-warning text-[10px] font-semibold">
        {{ t('clientDashboard.byNameBadge') }}
      </span>
    </template>
  </div>
</template>
