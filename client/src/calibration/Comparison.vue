<script setup lang="ts">
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import Card from '../components/Card.vue';
import { compareTakes, type Verification } from './comparison';
import type { Take } from './measure';
import { frequencies } from './response';

const props = defineProps<{
  verification: Verification;
  after: Record<string, Take>;
  seats: { id: string; name: string }[];
  zones: { id: string; name: string }[];
}>();
const { t } = useI18n({ useScope: 'global' });
const label = (key: string) => t('calibration.' + key);
const seat = ref('');
const zone = ref('');
const result = computed(() =>
  compareTakes(props.verification, props.after, seat.value, zone.value),
);
const timing = computed(() => props.verification.centers.length > 0);
const step = computed(() => {
  const r = result.value;
  if (!r) return 3;
  const max = Math.max(...r.before.map(Math.abs), ...r.after.map(Math.abs));
  return Math.max(1, Math.ceil(max / 3));
});
const x = (i: number) => 50 + (i * 640) / (frequencies.length - 1);
const y = (value: number) => 128 - (36 * value) / step.value;
const line = (values: number[]) => values.map((v, i) => [x(i), y(v)].join(',')).join(' ');
const bands = computed(() => {
  const ranges: { start: number; end: number }[] = [];
  result.value?.mask.forEach((used, i) => {
    if (!used) return;
    const last = ranges.at(-1);
    if (last && last.end === i - 1) last.end = i;
    else ranges.push({ start: i, end: i });
  });
  return ranges;
});
const format = (value: number) => (Math.round(value * 10) / 10).toFixed(1);
</script>
<template>
  <Card :title="label('comparison')">
    <div class="space-y-4">
      <div class="flex flex-wrap items-center gap-3">
        <span class="text-text-muted"
          >{{ label('paired') }} · {{ seats.length }} /
          {{ Object.keys(verification.before).length }}</span
        >
        <select
          v-if="seats.length > 1"
          v-model="seat"
          :aria-label="label('paired')"
          class="max-w-full rounded-lg border border-line bg-inset px-3 py-2"
        >
          <option value="">{{ label('average') }}</option>
          <option v-for="s in seats" :key="s.id" :value="s.id">{{ s.name }}</option>
        </select>
        <select
          v-if="zones.length"
          v-model="zone"
          :aria-label="label('together')"
          class="max-w-full rounded-lg border border-line bg-inset px-3 py-2"
        >
          <option value="">{{ label('together') }}</option>
          <option v-for="z in zones" :key="z.id" :value="z.id">{{ z.name }}</option>
        </select>
      </div>
      <template v-if="result">
        <div
          class="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-inset px-4 py-3 tabular-nums"
          role="status"
        >
          <div>
            <strong>{{ label(timing ? 'levelChange' : 'spreadChange') }}</strong>
            <p v-if="!timing" class="text-text-muted">
              {{ label('spread') }} · {{ format(result.initialSpread) }} →
              {{ format(result.finalSpread) }} dB
            </p>
            <p v-else class="text-text-muted">
              {{ label('crossBand') }} · {{ verification.centers.join(' / ') }} Hz
            </p>
          </div>
          <b
            class="text-xl"
            :class="{
              'text-success': result.change >= 0.05,
              'text-danger': result.change <= -0.05,
            }"
            >{{ result.change >= 0.05 ? '+' : '' }}{{ format(result.change) }} dB</b
          >
        </div>
        <div class="flex flex-wrap justify-center gap-5 font-semibold">
          <span
            v-for="(text, i) in ['before', 'after']"
            :key="text"
            class="flex items-center gap-2"
          >
            <svg width="28" height="6" aria-hidden="true">
              <path
                d="M0 3 H28"
                :stroke="i ? '#0d9980' : '#9661ef'"
                stroke-width="3"
                :stroke-dasharray="i ? 'none' : '6 3'"
              />
            </svg>
            {{ label(text) }}
          </span>
        </div>
        <svg
          viewBox="0 0 730 274"
          role="img"
          :aria-label="label('comparison')"
          class="mx-auto w-full max-w-4xl text-base tabular-nums"
        >
          <rect
            v-for="band in bands"
            :key="band.start"
            :x="x(band.start) - 4"
            :width="x(band.end) - x(band.start) + 8"
            y="20"
            height="216"
            fill="currentColor"
            opacity=".06"
          />
          <g v-for="n in [-3, -2, -1, 0, 1, 2, 3]" :key="n" fill="currentColor">
            <text x="40" :y="y(n * step) + 5" text-anchor="end">{{ n * step }}</text>
            <line
              x1="50"
              x2="690"
              :y1="y(n * step)"
              :y2="y(n * step)"
              stroke="currentColor"
              :opacity="n ? 0.15 : 0.45"
            />
          </g>
          <g v-for="i in [0, 16, 32, 48, 64, 80]" :key="i" fill="currentColor">
            <line :x1="x(i)" :x2="x(i)" y1="20" y2="236" stroke="currentColor" opacity=".12" />
            <text :x="x(i)" y="262" text-anchor="middle">{{ Math.round(frequencies[i]!) }} Hz</text>
          </g>
          <polyline
            v-for="(values, i) in [result.before, result.after]"
            :key="i"
            :points="line(values)"
            fill="none"
            stroke-width="2.8"
            stroke-linejoin="round"
            :stroke="i ? '#0d9980' : '#9661ef'"
            :stroke-dasharray="i ? 'none' : '6 3'"
          />
        </svg>
        <p class="text-text-muted">
          {{ label('comparisonHelp') }} {{ label(timing ? 'levelHelp' : 'spreadHelp') }}
        </p>
      </template>
      <p v-else>{{ label('noRange') }}</p>
    </div>
  </Card>
</template>
