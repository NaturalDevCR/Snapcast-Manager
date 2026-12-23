<script setup lang="ts">
// Frequency response plot with one draggable point per EQ band. The parent
// computes the curve (responseMath.ts); this component only draws it and
// turns pointer, wheel and key input into band changes.

import { computed, ref } from 'vue';
import type { EqBand, ResponsePoint } from '@shared/dsp';
import {
  FREQ_GRID,
  bandHasGain,
  dbToY,
  freqToX,
  nudgeBand,
  plotRange,
  roundFreq,
  roundGain,
  roundQ,
  xToFreq,
  yToDb,
} from './curveMath';

const props = withDefaults(
  defineProps<{
    points: ResponsePoint[];
    bands: EqBand[];
    selectedId?: string | null;
    nyquist?: number;
    ariaLabel?: string;
  }>(),
  { selectedId: null, nyquist: 24000, ariaLabel: 'Frequency response' },
);

const emit = defineEmits<{
  'update-band': [id: string, patch: Partial<EqBand>];
  select: [id: string];
}>();

const W = 800;
const H = 260;
const PAD_L = 34;
const PAD_R = 16;
const PAD_T = 8;
const PAD_B = 20;
const PW = W - PAD_L - PAD_R;
const PH = H - PAD_T - PAD_B;

const autoRange = computed(() =>
  plotRange([...props.points.map(p => p.db), ...props.bands.filter(b => b.enabled && bandHasGain(b.type)).map(b => b.gain)]),
);
// Held while a point is dragged: a scale that changed mid-drag would move
// the point away from the pointer. It is applied again on release.
const heldRange = ref<number | null>(null);
const range = computed(() => heldRange.value ?? autoRange.value);

const dbGrid = computed(() => {
  const step = range.value > 18 ? 12 : 6;
  const lines: number[] = [];
  for (let d = -range.value; d <= range.value; d += step) lines.push(d);
  return lines;
});

const x = (f: number) => PAD_L + freqToX(f, PW);
const y = (db: number) => PAD_T + dbToY(db, range.value, PH);

const curvePath = computed(() =>
  props.points.map((p, i) => `${i === 0 ? 'M' : 'L'}${x(p.f).toFixed(1)},${y(p.db).toFixed(1)}`).join(' '),
);

const fillPath = computed(() => {
  const first = props.points[0];
  const last = props.points[props.points.length - 1];
  if (!first || !last) return '';
  const zero = y(0).toFixed(1);
  return `${curvePath.value} L${x(last.f).toFixed(1)},${zero} L${x(first.f).toFixed(1)},${zero} Z`;
});

const handles = computed(() =>
  props.bands.map((b, i) => ({
    band: b,
    n: i + 1,
    cx: x(b.freq),
    cy: y(bandHasGain(b.type) ? b.gain : 0),
  })),
);

// ── pointer drag ─────────────────────────────────────────────────────────
const svg = ref<SVGSVGElement | null>(null);
const dragging = ref<string | null>(null);

function toPlot(ev: PointerEvent): { px: number; py: number } | null {
  const el = svg.value;
  if (!el) return null;
  const rect = el.getBoundingClientRect();
  if (rect.width === 0 || rect.height === 0) return null;
  return {
    px: ((ev.clientX - rect.left) / rect.width) * W - PAD_L,
    py: ((ev.clientY - rect.top) / rect.height) * H - PAD_T,
  };
}

function onPointerDown(ev: PointerEvent, band: EqBand) {
  emit('select', band.id);
  dragging.value = band.id;
  heldRange.value = autoRange.value;
  (ev.currentTarget as Element).setPointerCapture?.(ev.pointerId);
  ev.preventDefault();
}

function onPointerMove(ev: PointerEvent, band: EqBand) {
  if (dragging.value !== band.id) return;
  const p = toPlot(ev);
  if (!p) return;
  const patch: Partial<EqBand> = { freq: roundFreq(xToFreq(p.px, PW), props.nyquist) };
  if (bandHasGain(band.type)) patch.gain = roundGain(yToDb(p.py, range.value, PH));
  emit('update-band', band.id, patch);
}

function onPointerUp(ev: PointerEvent) {
  dragging.value = null;
  heldRange.value = null;
  (ev.currentTarget as Element).releasePointerCapture?.(ev.pointerId);
}

function onWheel(ev: WheelEvent, band: EqBand) {
  ev.preventDefault();
  emit('select', band.id);
  emit('update-band', band.id, { q: roundQ(ev.deltaY < 0 ? band.q * 1.1 : band.q / 1.1) });
}

function onKey(ev: KeyboardEvent, band: EqBand) {
  const patch = nudgeBand(band, ev.key, ev.shiftKey, props.nyquist);
  if (!patch) return;
  ev.preventDefault();
  emit('update-band', band.id, patch);
}

function fmtFreq(f: number): string {
  return f >= 1000 ? `${Number((f / 1000).toFixed(2))} kHz` : `${f} Hz`;
}

function handleLabel(h: { band: EqBand; n: number }): string {
  const b = h.band;
  const gain = bandHasGain(b.type) ? `, ${b.gain} dB` : '';
  return `${h.n}: ${b.type} ${fmtFreq(b.freq)}${gain}, Q ${b.q}`;
}
</script>

<template>
  <svg
    ref="svg"
    :viewBox="`0 0 ${W} ${H}`"
    class="w-full h-auto select-none touch-none"
    role="group"
    :aria-label="ariaLabel"
    data-testid="response-curve"
  >
    <!-- grid -->
    <g class="text-line" stroke="currentColor" stroke-width="1">
      <line v-for="g in FREQ_GRID" :key="`f${g.f}`" :x1="x(g.f)" :x2="x(g.f)" :y1="PAD_T" :y2="PAD_T + PH" :stroke-opacity="g.label ? 0.9 : 0.4" />
      <line v-for="d in dbGrid" :key="`d${d}`" :x1="PAD_L" :x2="PAD_L + PW" :y1="y(d)" :y2="y(d)" :stroke-opacity="d === 0 ? 1 : 0.5" />
    </g>
    <g class="fill-text-muted" font-size="10">
      <text v-for="g in FREQ_GRID.filter(g => g.label)" :key="`fl${g.f}`" :x="x(g.f)" :y="H - 6" text-anchor="middle">{{ g.label }}</text>
      <text v-for="d in dbGrid" :key="`dl${d}`" :x="PAD_L - 4" :y="y(d) + 3" text-anchor="end">{{ d > 0 ? `+${d}` : d }}</text>
    </g>

    <!-- curve -->
    <path :d="fillPath" class="fill-brand-primary/10" />
    <path :d="curvePath" fill="none" class="stroke-brand-primary" stroke-width="2.5" stroke-linejoin="round" data-testid="response-path" />

    <!-- band handles -->
    <g
      v-for="h in handles"
      :key="h.band.id"
      tabindex="0"
      role="button"
      :aria-label="handleLabel(h)"
      :aria-pressed="h.band.id === selectedId"
      class="focus:outline-none group"
      :style="{ cursor: dragging === h.band.id ? 'grabbing' : 'grab' }"
      :class="{ 'opacity-40': !h.band.enabled }"
      :data-testid="`band-handle-${h.n}`"
      @pointerdown="onPointerDown($event, h.band)"
      @pointermove="onPointerMove($event, h.band)"
      @pointerup="onPointerUp"
      @pointercancel="onPointerUp"
      @wheel="onWheel($event, h.band)"
      @keydown="onKey($event, h.band)"
      @focus="emit('select', h.band.id)"
    >
      <circle :cx="h.cx" :cy="h.cy" r="22" fill="transparent" />
      <circle
        :cx="h.cx"
        :cy="h.cy"
        r="10"
        stroke-width="2"
        class="stroke-white group-focus-visible:stroke-brand-primary"
        :class="h.band.id === selectedId ? 'fill-brand-primary' : 'fill-brand-primary/60'"
      />
      <text :x="h.cx" :y="h.cy + 3.5" text-anchor="middle" font-size="10" font-weight="700" class="fill-white pointer-events-none">{{ h.n }}</text>
    </g>
  </svg>
</template>
