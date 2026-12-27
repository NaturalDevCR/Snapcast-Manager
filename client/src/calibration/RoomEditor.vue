<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import type { CalibrationRoom, RoomZone, RoomSpeaker } from '@shared/roomCalibration';
import type { Output } from './link';
import Card from '../components/Card.vue';
import Button from '../components/ui/Button.vue';
import RoomPlan from './RoomPlan.vue';
import { catalog, profileFields, profileFor, setProfileValue, validProfiles } from './profiles';
import {
  dimensions,
  axes,
  surfaces,
  materials,
  addSpeaker,
  colors,
  inventory,
  validPlan,
} from './room';

const room = defineModel<CalibrationRoom>({ required: true });
const props = defineProps<{
  instances: Output[];
  busy: boolean;
  storageError: boolean;
}>();
const { t } = useI18n();
const label = (key: string) => t('calibration.' + key);
const valid = computed(() => validPlan(room.value));
const selected = ref(room.value.listeners[0]!.id);
const points = computed(() => [
  ...room.value.zones.flatMap((zone) => zone.speakers),
  ...room.value.listeners,
]);
const point = computed(
  () => points.value.find((p) => p.id === selected.value) ?? room.value.listeners[0]!,
);
const currentZone = computed(() =>
  room.value.zones.find((z) => z.speakers.some((p) => p.id === selected.value)),
);
const zoneName = (id: string) => props.instances.find((z) => z.id === id)?.name ?? label('missing');
const knownModels = computed(() => [
  ...new Set([
    ...catalog.map((p) => p.model),
    ...(room.value.profiles ?? []).map((p) => p.model),
    ...room.value.zones.flatMap((z) => z.speakers.map((p) => p.model.trim()).filter(Boolean)),
  ]),
]);
const profile = computed(() =>
  'model' in point.value && point.value.model.trim()
    ? profileFor(room.value, point.value.model)
    : null,
);
const profileError = ref(false);
watch([selected, () => profile.value?.model], () => (profileError.value = false));

function editProfile(model: string, key: (typeof profileFields)[number], event: Event) {
  const input = event.target as HTMLInputElement;
  const draft = { ...room.value, profiles: room.value.profiles?.map((p) => ({ ...p })) ?? [] };
  setProfileValue(draft, model, key, input.value === '' ? null : input.valueAsNumber);
  profileError.value = !input.validity.valid || !validProfiles(draft);
  if (!profileError.value) room.value.profiles = draft.profiles;
  input.value = String(profileFor(room.value, model)[key] ?? '');
}

function add(zone: RoomZone, copy?: RoomSpeaker) {
  const id = 's-' + crypto.getRandomValues(new Uint32Array(2)).join('-');
  addSpeaker(room.value, zone, id, copy);
  selected.value = id;
}
function toggle(id: string) {
  const zone = room.value.zones.find((z) => z.id === id);
  if (zone) {
    zone.selected = !zone.selected;
    selected.value = zone.speakers[0]!.id;
    return;
  }
  const next: RoomZone = { id, selected: true, speakers: [] };
  add(next);
  room.value.zones.push(next);
}
function addPoint() {
  const r = room.value;
  const id = 'mic-' + Date.now();
  r.listeners.push({
    id,
    name: '',
    x: +(r.width / 2).toFixed(2),
    y: +(r.length / 2).toFixed(2),
    z: Math.min(r.height, 1.2),
  });
  selected.value = id;
}
function remove() {
  const zone = currentZone.value;
  if (zone) {
    zone.speakers = zone.speakers.filter((p) => p.id !== selected.value);
    if (!zone.speakers.length) room.value.zones = room.value.zones.filter((z) => z.id !== zone.id);
  } else if (room.value.listeners.length > 1) {
    room.value.listeners = room.value.listeners.filter((p) => p.id !== selected.value);
  }
  selected.value = zone?.speakers[0]?.id ?? room.value.listeners[0]!.id;
}
function move(id: string, x: number, y: number) {
  const p = points.value.find((p) => p.id === id);
  if (p) Object.assign(p, { x, y });
}
function setDiameter(p: RoomSpeaker, event: Event) {
  const field = event.target as HTMLInputElement;
  p.diameter = field.value === '' ? null : field.valueAsNumber;
}
</script>
<template>
  <div class="grid gap-5 xl:grid-cols-2">
    <Card :title="label('plan')">
      <fieldset :disabled="busy" class="min-w-0 space-y-3">
        <label>{{ label('room') }}<input v-model.trim="room.name" maxlength="80" /></label>
        <div class="grid grid-cols-3 gap-2">
          <label v-for="key in dimensions" :key="key"
            >{{ label(key) }} (m)
            <input v-model.number="room[key]" type="number" min="1" max="100" step=".1" />
          </label>
        </div>
        <RoomPlan
          v-if="valid"
          :room="room"
          :selected="selected"
          :locked="busy"
          @select="selected = $event"
          @move="move"
        />
        <p v-else class="text-danger">{{ label('invalid') }}</p>
        <details class="rounded-xl border border-line px-3 py-2">
          <summary class="cursor-pointer font-semibold">{{ label('surfaces') }}</summary>
          <div class="grid grid-cols-2 gap-3 pt-3 sm:grid-cols-3">
            <label v-for="key in surfaces" :key="key"
              >{{ label(key) }}
              <select v-model="room.materials[key]">
                <option v-for="m in materials" :key="m" :value="m">{{ label(m) }}</option>
              </select>
            </label>
          </div>
        </details>
        <p class="text-xs leading-relaxed text-text-muted">{{ label('help') }}</p>
        <p v-if="storageError" class="text-danger" role="alert">{{ label('saved') }}</p>
      </fieldset>
    </Card>
    <Card :title="label('zones')">
      <fieldset :disabled="busy" class="min-w-0 space-y-4">
        <p class="text-text-muted">{{ label('need') }}</p>
        <div class="flex flex-wrap gap-2">
          <label
            v-for="z in instances"
            :key="z.id"
            class="rounded-lg border border-line p-2 has-checked:border-brand-primary has-checked:bg-brand-primary/5"
          >
            <input
              type="checkbox"
              :checked="room.zones.some((p) => p.id === z.id && p.selected)"
              :disabled="!z.dsp?.enabled && !room.zones.some((p) => p.id === z.id && p.selected)"
              @change="toggle(z.id)"
            />
            {{ z.name }} {{ z.dsp?.enabled || z.id.startsWith('peer:') ? '' : '· ' + label('off') }}
          </label>
        </div>
        <div v-for="(zone, i) in room.zones" :key="zone.id" class="space-y-2">
          <div class="flex items-center justify-between gap-2">
            <div class="min-w-0">
              <div class="flex items-center gap-2">
                <span
                  class="size-3 shrink-0 rounded-sm"
                  :style="{ backgroundColor: colors[i % colors.length] }"
                ></span>
                <strong class="truncate">{{ zoneName(zone.id) }}</strong>
                <span v-if="!zone.selected" class="text-xs text-text-muted">{{
                  label('excluded')
                }}</span>
              </div>
              <p class="mt-1 break-words text-xs text-text-muted">
                {{ inventory(zone, label('speaker')) }}
              </p>
            </div>
            <Button
              size="sm"
              variant="subtle"
              :disabled="!valid"
              @click="add(zone, zone.speakers.at(-1))"
              >+ {{ label('speaker') }}</Button
            >
          </div>
          <div class="flex flex-wrap gap-1.5">
            <button
              v-for="(p, j) in zone.speakers"
              :key="p.id"
              class="marker"
              :title="p.model"
              :aria-pressed="selected === p.id"
              :style="{ '--marker': colors[i % colors.length] }"
              @click="selected = p.id"
            >
              {{ i + 1 }}.{{ j + 1 }}
            </button>
          </div>
        </div>
        <div class="flex flex-wrap items-center gap-2 border-t border-line pt-3">
          <button
            v-for="(p, i) in room.listeners"
            :key="p.id"
            class="marker max-w-full truncate"
            :aria-pressed="selected === p.id"
            style="--marker: #00796e"
            @click="selected = p.id"
          >
            M{{ i + 1 }} {{ p.name }}
          </button>
          <Button variant="secondary" size="sm" :disabled="!valid" @click="addPoint"
            >+ {{ label('point') }}</Button
          >
        </div>
        <div class="space-y-3 rounded-xl border border-line p-3">
          <template v-if="'model' in point">
            <div class="grid grid-cols-3 gap-2">
              <label class="col-span-2"
                >{{ label('model') }}
                <input
                  v-model="point.model"
                  list="speaker-models"
                  maxlength="80"
                  placeholder="QSC AC-S6T"
                />
              </label>
              <datalist id="speaker-models">
                <option v-for="m in knownModels" :key="m" :value="m" />
              </datalist>
              <label
                >{{ label('diameter') }} (″)
                <input
                  :value="point.diameter"
                  type="number"
                  min=".1"
                  max="100"
                  step="any"
                  placeholder="6"
                  @input="setDiameter(point, $event)"
                />
              </label>
            </div>
            <div v-if="profile" class="space-y-2">
              <div class="grid grid-cols-3 gap-2">
                <label v-for="key in profileFields" :key="key">
                  {{ label(key) }}
                  <input
                    type="number"
                    min="0.1"
                    :max="key === 'sensitivity' ? 160 : 100000"
                    step="any"
                    placeholder="—"
                    :value="profile[key]"
                    @change="editProfile(point.model, key, $event)"
                  />
                </label>
              </div>
              <p v-if="profileError" role="alert" class="text-xs text-danger">
                {{ label('invalidProfile') }}
              </p>
              <p class="text-xs leading-relaxed text-text-muted">{{ label('profile') }}</p>
            </div>
            <p v-else class="text-xs text-text-muted">{{ label('unnamed') }}</p>
          </template>
          <label v-else
            >{{ label('listener')
            }}<input v-model="point.name" maxlength="48" :placeholder="label('seat')"
          /></label>
          <div class="grid grid-cols-3 gap-2">
            <label v-for="(a, j) in axes" :key="a"
              >{{ a.toUpperCase() }} (m)
              <input
                v-model.number="point[a]"
                type="number"
                min="0"
                :max="room[dimensions[j]!]"
                step=".01"
              />
            </label>
          </div>
          <div class="flex flex-wrap gap-2">
            <Button
              v-if="currentZone && 'model' in point"
              size="sm"
              variant="secondary"
              :disabled="!valid"
              @click="add(currentZone, point)"
              >{{ label('duplicate') }}</Button
            >
            <Button
              v-if="currentZone || room.listeners.length > 1"
              size="sm"
              variant="danger-subtle"
              @click="remove"
              >{{ label('remove') }}</Button
            >
          </div>
        </div>
      </fieldset>
    </Card>
  </div>
</template>
<style scoped>
@reference "../style.css";
input:not([type='checkbox']),
select {
  @apply mt-1 block w-full min-w-0 rounded-lg border border-line bg-inset px-2 py-2 text-sm text-text-main;
}
label {
  @apply block min-w-0 text-xs font-medium text-text-muted;
}
.marker {
  @apply min-w-10 rounded-lg border border-line px-2 py-1.5 text-xs font-semibold;
  border-color: var(--marker);
}
.marker[aria-pressed='true'] {
  color: white;
  background: var(--marker);
}
</style>
