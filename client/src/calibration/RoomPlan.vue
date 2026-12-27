<script setup lang="ts">
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import type { CalibrationRoom, RoomPosition } from '@shared/roomCalibration';
import { colors } from './room';

const props = defineProps<{ room: CalibrationRoom; locked: boolean; selected: string }>();
const emit = defineEmits<{ move: [id: string, x: number, y: number]; select: [id: string] }>();
const { t } = useI18n();
const iso = ref(false);
const drag = ref<string>();
const markers = computed(() => [
  ...props.room.zones.flatMap((zone, i) =>
    zone.speakers.map((p, j) => ({
      ...p,
      color: colors[i % colors.length],
      tag: i + 1 + '.' + (j + 1),
      description:
        (p.model || t('calibration.speaker')) + (p.diameter ? ' · ' + p.diameter + '″' : ''),
      enabled: zone.selected,
      speaker: true,
    })),
  ),
  ...props.room.listeners.map((p, i) => ({
    ...p,
    color: '#00796e',
    tag: 'M' + (i + 1),
    description: p.name || t('calibration.listener'),
    enabled: true,
    speaker: false,
  })),
]);
const scale = computed(() => {
  const { width: w, length: l, height: h } = props.room;
  return iso.value
    ? Math.min(450 / ((w + l) * 0.866), 270 / ((w + l) * 0.5 + h))
    : Math.min(430 / w, 264 / l);
});
function project({ x, y, z }: RoomPosition) {
  const u = x - props.room.width / 2;
  const v = y - props.room.length / 2;
  const s = scale.value;
  return {
    x: 260 + s * (iso.value ? 0.866 * (u - v) : u),
    y: 166 + s * (iso.value ? (u + v) / 2 + props.room.height / 2 - z : v),
  };
}
function perimeter(z: number) {
  const { width, length } = props.room;
  return [
    project({ x: 0, y: 0, z }),
    project({ x: width, y: 0, z }),
    project({ x: width, y: length, z }),
    project({ x: 0, y: length, z }),
  ] as const;
}
const floor = computed(() => perimeter(0));
const top = computed(() => perimeter(props.room.height));
const grid = computed(() => {
  const { width, length } = props.room;
  const lines = [];
  for (let x = 1; x < width; x++)
    lines.push([project({ x, y: 0, z: 0 }), project({ x, y: length, z: 0 })]);
  for (let y = 1; y < length; y++)
    lines.push([project({ x: 0, y, z: 0 }), project({ x: width, y, z: 0 })]);
  return lines;
});
function polygon(points: readonly { x: number; y: number }[]) {
  return points.map((p) => [p.x, p.y].join(',')).join(' ');
}
function begin(e: PointerEvent, id: string) {
  if (props.locked) return;
  emit('select', id);
  if (iso.value) return;
  (e.currentTarget as Element).setPointerCapture(e.pointerId);
  drag.value = id;
}
function move(e: PointerEvent) {
  if (!drag.value || props.locked || iso.value) return;
  const matrix = (e.currentTarget as SVGSVGElement).getScreenCTM();
  if (!matrix) return;
  const p = new DOMPoint(e.clientX, e.clientY).matrixTransform(matrix.inverse());
  const coord = (offset: number, extent: number) =>
    Math.min(extent, Math.max(0, Math.round((offset / scale.value + extent / 2) * 100) / 100));
  emit('move', drag.value, coord(p.x - 260, props.room.width), coord(p.y - 166, props.room.length));
}
</script>
<template>
  <div class="rounded-xl bg-inset px-2 pb-2 pt-3 border border-line">
    <div class="flex flex-wrap items-center justify-between gap-2 px-2">
      <span class="text-xs font-semibold tabular-nums"
        >{{ +(room.width * room.length).toFixed(2) }} m² ·
        {{ +(room.width * room.length * room.height).toFixed(2) }} m³</span
      >
      <div class="flex rounded-lg bg-brand-surface border border-line p-0.5">
        <button
          v-for="d in [2, 3]"
          :key="d"
          :aria-pressed="iso === (d === 3)"
          class="rounded-md px-3 py-1 text-xs font-semibold aria-pressed:bg-brand-primary aria-pressed:text-white"
          @click="iso = d === 3"
        >
          {{ d }}D
        </button>
      </div>
    </div>
    <svg
      viewBox="0 0 520 330"
      class="w-full text-text-muted"
      :aria-label="t('calibration.plan')"
      @pointermove="move"
      @lostpointercapture="drag = undefined"
      @pointerup="drag = undefined"
      @pointercancel="drag = undefined"
    >
      <polygon
        :points="polygon(floor)"
        fill="var(--brand-surface)"
        stroke="currentColor"
        stroke-width="2.5"
      />
      <polyline
        v-for="(pair, i) in grid"
        :key="i"
        :points="polygon(pair)"
        stroke="currentColor"
        opacity=".15"
      />
      <template v-if="iso">
        <polygon
          v-for="i in [1, 3]"
          :key="i"
          :points="polygon([floor[0], floor[i]!, top[i]!, top[0]])"
          fill="var(--brand-primary)"
          :fill-opacity="i === 1 ? 0.06 : 0.12"
          stroke="currentColor"
        />
        <polygon :points="polygon(top)" fill="none" stroke="currentColor" stroke-dasharray="4 4" />
        <line
          v-for="(p, i) in floor"
          :key="i"
          :x1="p.x"
          :y1="p.y"
          :x2="top[i]!.x"
          :y2="top[i]!.y"
          stroke="currentColor"
          opacity=".6"
        />
        <text :x="top[1].x + 5" :y="(top[1].y + floor[1].y) / 2" font-size="12" fill="currentColor">
          {{ room.height }} m
        </text>
      </template>
      <g v-else fill="currentColor" text-anchor="middle" font-size="14">
        <text x="260" :y="floor[0].y - 13">N · {{ room.width }} m</text>
        <text :x="floor[2].x + 22" y="166" :transform="'rotate(90 ' + (floor[2].x + 22) + ' 166)'">
          {{ room.length }} m
        </text>
      </g>
      <g
        v-for="p in markers"
        :key="p.id"
        :transform="'translate(' + project(p).x + ' ' + project(p).y + ')'"
        :opacity="p.enabled ? 1 : 0.45"
        :style="{ cursor: iso ? 'pointer' : 'grab', touchAction: 'none' }"
        @pointerdown="begin($event, p.id)"
      >
        <title>{{ p.tag }} · {{ p.description }} · {{ p.x }}, {{ p.y }}, {{ p.z }} m</title>
        <line
          v-if="iso"
          x1="0"
          x2="0"
          y1="0"
          :y2="p.z * scale"
          :stroke="p.color"
          stroke-dasharray="3 3"
        />
        <circle v-if="iso" :cy="p.z * scale" r="3" :fill="p.color" />
        <circle v-if="p.id === selected" r="20" :stroke="p.color" fill="none" stroke-width="2" />
        <rect v-if="p.speaker" x="-15" y="-13" width="30" height="26" rx="7" :fill="p.color" />
        <circle v-else r="15" :fill="p.color" />
        <text
          text-anchor="middle"
          fill="white"
          y="4"
          font-weight="600"
          font-size="12"
          class="select-none"
        >
          {{ p.tag }}
        </text>
      </g>
    </svg>
  </div>
</template>
