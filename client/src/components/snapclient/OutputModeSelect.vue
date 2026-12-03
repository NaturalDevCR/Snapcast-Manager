<script setup lang="ts">
// How an instance feeds its DAC: stereo as is, mono (L+R on both
// channels) or balanced (mono plus the inverted signal on the right). The
// server builds the ALSA PCM for each; see services/snapclientOutputs.ts.
import { useI18n } from 'vue-i18n';
import type { OutputMode } from '@shared/snapclientInstances';

defineProps<{ modelValue: OutputMode }>();
const emit = defineEmits<{ 'update:modelValue': [OutputMode] }>();
const { t } = useI18n({ useScope: 'global' });

const modes: { value: OutputMode; label: string; hint: string }[] = [
  { value: 'stereo', label: 'clientDashboard.outputModeStereo', hint: 'clientDashboard.outputModeStereoHint' },
  { value: 'mono', label: 'clientDashboard.outputModeMono', hint: 'clientDashboard.outputModeMonoHint' },
  { value: 'balanced', label: 'clientDashboard.outputModeBalanced', hint: 'clientDashboard.outputModeBalancedHint' },
];
</script>

<template>
  <div class="space-y-2" role="radiogroup" :aria-label="t('clientDashboard.outputMode')">
    <label
      v-for="m in modes"
      :key="m.value"
      :data-test="`output-mode-${m.value}`"
      :class="[
        'flex items-start gap-3 p-3 rounded-xl border cursor-pointer transition-all',
        modelValue === m.value
          ? 'border-brand-primary/50 bg-brand-primary/10'
          : 'border-line bg-inset hover:border-brand-primary/30 hover:bg-line',
      ]"
    >
      <input
        type="radio"
        name="output-mode"
        :value="m.value"
        :checked="modelValue === m.value"
        class="mt-0.5 accent-brand-primary"
        @change="emit('update:modelValue', m.value)"
      />
      <span class="flex-1 min-w-0">
        <span class="block text-xs font-bold text-text-main">{{ t(m.label) }}</span>
        <span class="block text-[11px] text-text-muted">{{ t(m.hint) }}</span>
      </span>
    </label>
  </div>
</template>
