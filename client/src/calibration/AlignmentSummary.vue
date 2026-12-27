<script setup lang="ts">
import type { AlignmentChange } from '@shared/roomCalibration';
import { useI18n } from 'vue-i18n';
defineProps<{ change?: AlignmentChange }>();
const { t } = useI18n();
</script>
<template>
  <p v-if="change" class="mt-1 flex flex-wrap gap-2 text-sm tabular-nums">
    <span class="rounded-lg bg-inset p-2"
      >{{ t('calibration.delay') }} +{{ change.delayMs.toFixed(1) }} ms</span
    >
    <span class="rounded-lg bg-inset p-2">{{
      t(change.flip ? 'calibration.flip' : 'calibration.keepPolarity')
    }}</span>
    <span v-if="change.allpass" class="rounded-lg bg-inset p-2"
      >{{ t('dsp.typeAllpass') }} · {{ change.allpass.freq }} Hz · Q {{ change.allpass.q }}</span
    >
  </p>
  <p v-else class="text-text-muted">{{ t('calibration.unchanged') }}</p>
</template>
