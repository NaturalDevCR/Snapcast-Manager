<script setup lang="ts">
// Horizontal peak/RMS bars for one signal point (capture or playback), one
// row per channel, scaled -60..0 dBFS. Peaks at or above -0.5 dBFS turn red.

import { computed } from 'vue';

const props = withDefaults(
  defineProps<{
    label: string;
    peak: number[];
    rms: number[];
    channelLabels?: string[];
  }>(),
  { channelLabels: () => ['L', 'R'] },
);

const FLOOR = -60;

function pct(db: number | undefined): number {
  if (db === undefined || !Number.isFinite(db)) return 0;
  return Math.max(0, Math.min(100, ((db - FLOOR) / -FLOOR) * 100));
}

const rows = computed(() =>
  props.channelLabels.map((name, i) => {
    const peak = props.peak[i];
    return {
      name,
      peakPct: pct(peak),
      rmsPct: pct(props.rms[i]),
      clip: peak !== undefined && peak >= -0.5,
      text: peak === undefined || !Number.isFinite(peak) || peak <= FLOOR ? '−∞' : peak.toFixed(1),
    };
  }),
);
</script>

<template>
  <div class="space-y-1" role="group" :aria-label="label">
    <p class="text-[10px] font-semibold text-text-muted uppercase tracking-wider">{{ label }}</p>
    <div v-for="row in rows" :key="row.name" class="flex items-center gap-2">
      <span class="w-3 text-[10px] font-bold text-text-muted">{{ row.name }}</span>
      <div class="relative h-2.5 flex-1 overflow-hidden rounded-full bg-inset" data-testid="level-bar">
        <div class="absolute inset-y-0 left-0 bg-brand-primary/35 transition-[width] duration-150" :style="{ width: `${row.peakPct}%` }" />
        <div
          class="absolute inset-y-0 left-0 transition-[width] duration-150"
          :class="row.clip ? 'bg-danger' : 'bg-brand-primary'"
          :style="{ width: `${row.rmsPct}%` }"
        />
      </div>
      <span class="w-10 text-right font-mono text-[10px] tabular-nums" :class="row.clip ? 'text-danger' : 'text-text-muted'">{{ row.text }}</span>
    </div>
  </div>
</template>
