<script setup lang="ts">
// One ALSA control on the mixer page: mute switch, volume (all channels
// together, or one slider per channel after "Adjust L/R") and enum options.
// Emits one MixerChange per write; the page applies it.
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import Toggle from '../ui/Toggle.vue';
import Select from '../ui/Select.vue';
import type { MixerChange, MixerControl } from '../../stores/alsaMixer';

const props = defineProps<{ control: MixerControl; busy?: boolean }>();
const emit = defineEmits<{ change: [MixerChange] }>();
const { t } = useI18n({ useScope: 'global' });

const THROTTLE_MS = 150;
const target = computed(() => ({ name: props.control.name, index: props.control.index }));
const channels = computed(() => props.control.volume?.channels ?? []);
const differ = computed(() => new Set(channels.value.map(c => c.percent)).size > 1);
const expanded = ref(false);

// Local slider values, so dragging is smooth while writes are in flight.
const together = ref(0);
const perChannel = ref<number[]>([]);
function syncFromControl() {
  together.value = Math.max(0, ...channels.value.map(c => c.percent));
  perChannel.value = channels.value.map(c => c.percent);
}
watch(() => props.control, syncFromControl, { immediate: true, deep: true });

const switchOn = computed(() => props.control.switch?.channels.some(c => c.on) ?? true);
const db = computed(() => channels.value[0]?.db ?? null);

// Throttled while dragging, then once on release.
let timer: ReturnType<typeof setTimeout> | null = null;
let pending: MixerChange | null = null;
function send(change: MixerChange, final: boolean) {
  pending = change;
  if (final) {
    if (timer) clearTimeout(timer);
    timer = null;
    flush();
    return;
  }
  if (timer) return;
  flush();
  timer = setTimeout(() => {
    timer = null;
    flush();
  }, THROTTLE_MS);
}
function flush() {
  if (!pending) return;
  emit('change', pending);
  pending = null;
}
// The page unmounts rows when it switches cards. A drag value still waiting
// here is dropped: emitted now, the page would apply it to the new card.
onBeforeUnmount(() => {
  if (timer) clearTimeout(timer);
  pending = null;
});

function onTogether(event: Event, final: boolean) {
  together.value = parseInt((event.target as HTMLInputElement).value, 10);
  send({ ...target.value, percent: together.value }, final);
}
function onChannel(i: number, event: Event, final: boolean) {
  perChannel.value[i] = parseInt((event.target as HTMLInputElement).value, 10);
  send({ ...target.value, percents: [...perChannel.value] }, final);
}
function onSwitch(on: boolean) {
  emit('change', { ...target.value, on });
}
function onItem(item: string | number) {
  emit('change', { ...target.value, item: String(item) });
}
</script>

<template>
  <div class="rounded-xl border border-line bg-inset p-3 space-y-2.5" :data-test="`mixer-control-${control.name}-${control.index}`">
    <div class="flex items-center justify-between gap-3">
      <div class="min-w-0 flex items-center gap-2 flex-wrap">
        <span class="text-sm font-semibold text-text-main truncate">{{ control.name }}<span v-if="control.index > 0" class="text-text-muted"> #{{ control.index }}</span></span>
        <span
          v-if="control.switch && !switchOn"
          class="px-1.5 py-0.5 rounded bg-danger/10 border border-danger/20 text-danger text-[10px] font-semibold"
          data-test="muted-badge"
        >{{ t('mixer.muted') }}</span>
        <span
          v-if="differ"
          class="px-1.5 py-0.5 rounded bg-warning/10 border border-warning/20 text-warning text-[10px] font-semibold"
          data-test="differ-badge"
        >{{ t('mixer.channelsDiffer') }}</span>
      </div>
      <Toggle
        v-if="control.switch"
        :model-value="switchOn"
        :disabled="busy"
        :label="t('mixer.soundOn', { name: control.name })"
        data-test="switch"
        @update:model-value="onSwitch"
      />
    </div>

    <template v-if="control.volume">
      <div v-if="!expanded" class="flex items-center gap-3">
        <input
          type="range"
          min="0"
          max="100"
          :value="together"
          :aria-label="t('mixer.volumeOf', { name: control.name })"
          class="flex-1 h-1.5 rounded-full appearance-none cursor-pointer bg-line accent-brand-primary"
          data-test="volume"
          @input="onTogether($event, false)"
          @change="onTogether($event, true)"
        />
        <span class="w-24 text-right text-[11px] font-mono text-text-main">
          {{ together }}%<span v-if="db !== null && !differ" class="text-text-muted"> {{ db.toFixed(1) }} dB</span>
        </span>
      </div>
      <div v-else class="space-y-2" data-test="channels">
        <div v-for="(ch, i) in channels" :key="ch.name" class="flex items-center gap-3">
          <span class="w-24 text-[11px] text-text-muted truncate">{{ ch.name }}</span>
          <input
            type="range"
            min="0"
            max="100"
            :value="perChannel[i]"
            :aria-label="t('mixer.volumeOfChannel', { name: control.name, channel: ch.name })"
            class="flex-1 h-1.5 rounded-full appearance-none cursor-pointer bg-line accent-brand-primary"
            @input="onChannel(i, $event, false)"
            @change="onChannel(i, $event, true)"
          />
          <span class="w-12 text-right text-[11px] font-mono text-text-main">{{ perChannel[i] }}%</span>
        </div>
      </div>
      <button
        v-if="channels.length > 1"
        type="button"
        class="text-[11px] font-semibold text-brand-primary-text hover:underline"
        data-test="toggle-channels"
        @click="expanded = !expanded"
      >{{ expanded ? t('mixer.joinChannels') : t('mixer.adjustChannels') }}</button>
    </template>

    <Select
      v-if="control.enumeration"
      :model-value="control.enumeration.current"
      :options="control.enumeration.items.map(item => ({ value: item, label: item }))"
      :disabled="busy"
      @update:model-value="onItem"
    />
  </div>
</template>
