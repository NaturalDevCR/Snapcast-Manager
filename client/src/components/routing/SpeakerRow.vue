<script setup lang="ts">
// One speaker inside an expanded zone of Routing.vue: its name, volume and
// mute, and behind the "adjust" button its latency, its zone and, while it is
// disconnected, a way to forget it.
import { computed, nextTick, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useSnapcastStore, type SnapcastClient } from '../../stores/snapcast';
import Button from '../ui/Button.vue';
import ConfirmDialog from '../ConfirmDialog.vue';
import Select, { type SelectOption } from '../ui/Select.vue';

const props = defineProps<{
  client: SnapcastClient;
  /** Zones this speaker can be in, its current one included. */
  zoneOptions: SelectOption[];
  zoneId: string;
  /** Whether it shares its zone, so it can be given one of its own. */
  shared: boolean;
}>();

// The zone view does the move: this row is gone by the time it finishes, and a
// removed component can no longer say so.
const emit = defineEmits<{ move: [groupId: string | null] }>();

const { t } = useI18n({ useScope: 'global' });
const snapcastStore = useSnapcastStore();

const name = computed(() => props.client.config.name || props.client.host.name || t('routing.unnamedClient'));

// ---- rename ----
const renaming = ref(false);
const newName = ref('');
const nameInput = ref<HTMLInputElement | null>(null);

async function startRename() {
  newName.value = props.client.config.name || props.client.host.name;
  renaming.value = true;
  await nextTick();
  nameInput.value?.focus();
}

// Closing first is what makes Enter and Escape safe: both remove the input,
// whose blur then finds the rename already over.
function submitRename() {
  if (!renaming.value) return;
  renaming.value = false;
  const next = newName.value.trim();
  if (next && next !== props.client.config.name) void snapcastStore.setClientName(props.client.id, next);
}

// ---- volume ----
// The slider has its own value while it moves, so a status that arrives
// meanwhile does not pull it back.
const draggedPercent = ref<number | null>(null);
const percent = computed(() => draggedPercent.value ?? props.client.config.volume.percent);

async function commitVolume(event: Event) {
  const value = Number((event.target as HTMLInputElement).value);
  await snapcastStore.setClientVolume(props.client.id, { percent: value, muted: props.client.config.volume.muted });
  draggedPercent.value = null;
}

function toggleMute() {
  const { percent, muted } = props.client.config.volume;
  void snapcastStore.setClientVolume(props.client.id, { percent, muted: !muted });
}

// ---- latency, zone, forget ----
const adjusting = ref(false);
const MAX_LATENCY_MS = 10_000;
const currentLatency = computed(() => props.client.config.latency ?? 0);
const latency = ref<number | string>(currentLatency.value);
watch(currentLatency, (value) => { latency.value = value; });

async function commitLatency() {
  const value = latency.value;
  if (typeof value === 'number' && Number.isInteger(value) && Math.abs(value) <= MAX_LATENCY_MS && value !== currentLatency.value) {
    await snapcastStore.setClientLatency(props.client.id, value);
  }
  // Snapserver lowers a value its buffer has no room for: show what it kept.
  latency.value = currentLatency.value;
}

const OWN_ZONE = '';
const moveOptions = computed(() =>
  props.shared ? [...props.zoneOptions, { value: OWN_ZONE, label: t('routing.ownZone') }] : props.zoneOptions
);

function move(value: string | number) {
  if (value !== props.zoneId) emit('move', value === OWN_ZONE ? null : String(value));
}

const confirmingForget = ref(false);
</script>

<template>
  <div class="p-3 rounded-xl bg-brand-surface border border-line w-full" :class="client.connected ? '' : 'opacity-80'">
    <div class="flex flex-col @lg:flex-row items-start @lg:items-center justify-between gap-3 w-full">
      <!-- Identity -->
      <div class="flex items-center gap-4 min-w-0 w-full @lg:w-1/2">
        <div class="w-10 h-10 rounded-xl bg-inset border border-line flex items-center justify-center shrink-0 transition-colors"
             :class="client.connected ? 'text-text-main' : 'text-text-muted'">
          <span class="material-symbols-outlined text-[20px]" aria-hidden="true">{{ client.config.name ? 'speaker' : 'smartphone' }}</span>
        </div>
        <div class="min-w-0 flex flex-col w-full">
          <input
            v-if="renaming"
            ref="nameInput"
            v-model="newName"
            type="text"
            maxlength="200"
            :aria-label="t('routing.renameZone', { name })"
            class="bg-brand-surface border border-brand-primary/50 outline-none rounded-lg px-2 py-1 text-sm text-text-main focus:ring-2 focus:ring-brand-primary/30 w-full transition-all"
            @keydown.enter="submitRename"
            @keydown.esc="renaming = false"
            @blur="submitRename"
          >
          <button
            v-else
            type="button"
            class="flex items-center gap-2 group/name w-full text-left"
            :aria-label="t('routing.renameZone', { name })"
            @click="startRename"
          >
            <span class="text-sm font-semibold text-text-main truncate group-hover/name:text-brand-primary transition-colors">{{ name }}</span>
            <span class="material-symbols-outlined text-[14px] text-text-muted opacity-0 group-hover/name:opacity-100 group-focus-visible/name:opacity-100 transition-all" aria-hidden="true">edit</span>
          </button>
          <div class="flex items-center gap-1.5 mt-0.5">
            <div class="w-1.5 h-1.5 rounded-full" :class="client.connected ? 'bg-success' : 'bg-danger'" aria-hidden="true"></div>
            <span class="text-[11px] text-text-muted truncate font-mono">{{ client.host.ip.replace(/^::ffff:/, '') }}</span>
            <span v-if="!client.connected" class="text-[11px] font-semibold text-danger">· {{ t('routing.offline') }}</span>
            <span v-if="currentLatency" class="text-[11px] text-text-muted whitespace-nowrap">· {{ t('routing.latencyValue', { ms: currentLatency }) }}</span>
          </div>
        </div>
      </div>

      <!-- Volume -->
      <div class="flex items-center gap-3 w-full @lg:w-auto shrink-0 justify-end">
        <button type="button"
                class="p-2 min-w-[40px] min-h-[40px] flex items-center justify-center rounded-lg transition-colors hover:bg-inset border border-transparent"
                :class="client.config.volume.muted ? 'text-danger bg-danger/10 border-danger/20' : 'text-text-muted hover:text-text-main'"
                :aria-pressed="client.config.volume.muted"
                :aria-label="client.config.volume.muted ? t('routing.unmuteClient', { name }) : t('routing.muteClient', { name })"
                @click="toggleMute">
          <span class="material-symbols-outlined text-[18px]" aria-hidden="true">{{ client.config.volume.muted ? 'volume_off' : 'volume_up' }}</span>
        </button>
        <input type="range" min="0" max="100"
               class="w-full @lg:w-32 h-2 bg-line rounded-full appearance-none cursor-pointer accent-brand-primary"
               :aria-label="t('routing.volumeFor', { name })"
               :value="percent"
               @input="draggedPercent = Number(($event.target as HTMLInputElement).value)"
               @change="commitVolume">
        <span class="text-xs font-medium tabular-nums w-14 text-right" :class="client.config.volume.muted ? 'text-danger' : 'text-text-muted'">
          {{ client.config.volume.muted ? t('routing.muted') : percent + '%' }}
        </span>
        <button type="button"
                class="p-2 min-w-[40px] min-h-[40px] flex items-center justify-center rounded-lg transition-colors hover:bg-inset text-text-muted hover:text-text-main"
                :class="adjusting ? 'bg-inset text-text-main' : ''"
                :aria-expanded="adjusting"
                :aria-label="t('routing.adjustClient', { name })"
                @click="adjusting = !adjusting">
          <span class="material-symbols-outlined text-[18px]" aria-hidden="true">tune</span>
        </button>
      </div>
    </div>

    <!-- Adjust -->
    <div v-if="adjusting" class="mt-3 pt-3 border-t border-line grid gap-4 @lg:grid-cols-2">
      <label class="block min-w-0">
        <span class="block text-xs font-medium text-text-main mb-1.5">{{ t('routing.latency') }}</span>
        <input v-model="latency" type="number" step="1" :min="-MAX_LATENCY_MS" :max="MAX_LATENCY_MS"
               class="w-28 bg-inset border border-line outline-none rounded-lg px-3 py-2 text-sm tabular-nums text-text-main focus:border-brand-primary/50 focus:ring-2 focus:ring-brand-primary/30"
               @change="commitLatency">
        <span class="block text-xs text-text-muted mt-1.5">{{ t('routing.latencyHint') }}</span>
      </label>
      <label v-if="moveOptions.length > 1" class="block min-w-0">
        <span class="block text-xs font-medium text-text-main mb-1.5">{{ t('routing.zone') }}</span>
        <Select :model-value="zoneId" :options="moveOptions" @update:model-value="move" />
        <span class="block text-xs text-text-muted mt-1.5">{{ t('routing.zoneHint') }}</span>
      </label>
      <div v-if="!client.connected" class="@lg:col-span-2 flex flex-wrap items-center justify-between gap-3">
        <span class="text-xs text-text-muted">{{ t('routing.forgetHint') }}</span>
        <Button variant="danger-subtle" size="sm" @click="confirmingForget = true">{{ t('routing.forget') }}</Button>
      </div>
    </div>

    <ConfirmDialog
      v-model="confirmingForget"
      type="danger"
      :title="t('routing.forgetTitle', { name })"
      :message="t('routing.forgetMessage')"
      :confirm-text="t('routing.forget')"
      :cancel-text="t('common.cancel')"
      @confirm="snapcastStore.deleteClient(client.id)"
    />
  </div>
</template>
