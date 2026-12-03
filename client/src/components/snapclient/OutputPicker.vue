<script setup lang="ts">
// Choose a physical port for a snapclient instance. Saving a new port
// requires playing the test tone on it and ticking "I heard the tone", so
// a zone is never bound to a DAC the user has not identified by ear.
import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useSnapclientInstancesStore, type PhysicalOutput, type SilentUsbAudio } from '../../stores/snapclientInstances';
import type { OutputMode } from '@shared/snapclientInstances';

type Selection = { outputPath: string; outputDev: number };

const props = withDefaults(defineProps<{
  outputs: PhysicalOutput[];
  /** Connected USB audio devices with no ALSA card, so not pickable. */
  silent?: SilentUsbAudio[];
  instanceId: string | null;
  zoneName: string;
  modelValue: Selection | null;
  confirmed: boolean;
  /** The tone plays the way the instance would. */
  outputMode?: OutputMode;
}>(), { silent: () => [], outputMode: 'stereo' });
const emit = defineEmits<{ 'update:modelValue': [Selection]; 'update:confirmed': [boolean] }>();

const { t } = useI18n({ useScope: 'global' });
const store = useSnapclientInstancesStore();

const tone = ref<{ state: 'idle' | 'playing' | 'played' | 'failed'; message: string }>({ state: 'idle', message: '' });

const key = (o: { path: string; device: number }) => `${o.path}#${o.device}`;
const selectedKey = computed(() => (props.modelValue ? `${props.modelValue.outputPath}#${props.modelValue.outputDev}` : ''));

// Bumped on every selection change and every new tone request, so a response
// that arrives after either is ignored instead of marking the wrong port as tested.
let toneRequest = 0;

watch(selectedKey, () => {
  toneRequest++;
  tone.value = { state: 'idle', message: '' };
});

function usedByOther(o: PhysicalOutput): boolean {
  return !!o.inUseBy && o.inUseBy.id !== props.instanceId;
}

function select(o: PhysicalOutput) {
  emit('update:modelValue', { outputPath: o.path, outputDev: o.device });
  emit('update:confirmed', false);
}

async function playTone() {
  if (!props.modelValue) return;
  const request = ++toneRequest;
  const target = selectedKey.value;
  emit('update:confirmed', false);
  tone.value = { state: 'playing', message: '' };
  const stale = () => request !== toneRequest || target !== selectedKey.value;
  try {
    const { pcm } = await store.testOutputTone({ ...props.modelValue, outputMode: props.outputMode });
    if (stale()) return;
    tone.value = { state: 'played', message: t('clientDashboard.tonePlayed', { pcm }) };
  } catch (err: any) {
    if (stale()) return;
    tone.value = { state: 'failed', message: t('clientDashboard.toneFailed', { error: err.message }) };
  }
}
</script>

<template>
  <div class="space-y-3">
    <!-- An Apple USB-C adapter with nothing in its jack, or snd-usb-audio
         not loaded, leaves a connected DAC with no ALSA card. -->
    <ul v-if="silent.length > 0" class="space-y-1.5" data-test="silent-usb-audio">
      <li
        v-for="s in silent"
        :key="s.port"
        class="flex items-start gap-2 p-2.5 rounded-xl bg-warning/10 border border-warning/20 text-xs text-text-main"
      >
        <span class="material-symbols-outlined text-warning text-[1rem]" aria-hidden="true">info</span>
        <span>{{ t(s.reason === 'no-plug' ? 'clientDashboard.silentNoPlug' : 'clientDashboard.silentNoDriver', { product: s.product, port: s.port }) }}</span>
      </li>
    </ul>
    <div v-if="outputs.length === 0" class="p-3 rounded-xl bg-inset border border-line text-xs text-text-muted italic">
      {{ t('clientDashboard.noPhysicalOutputs') }}
    </div>
    <div v-else class="space-y-2 max-h-56 overflow-y-auto pr-1">
      <label
        v-for="o in outputs"
        :key="key(o)"
        :class="[
          'flex items-start gap-3 p-3 rounded-xl border transition-all',
          usedByOther(o)
            ? 'border-line bg-inset opacity-40 cursor-not-allowed'
            : selectedKey === key(o)
              ? 'border-brand-primary/50 bg-brand-primary/10 cursor-pointer'
              : 'border-line bg-inset hover:border-brand-primary/30 hover:bg-line cursor-pointer',
        ]"
      >
        <input
          type="radio"
          name="physical-output"
          :checked="selectedKey === key(o)"
          :disabled="usedByOther(o)"
          class="mt-0.5 accent-brand-primary"
          @change="select(o)"
        />
        <div class="flex-1 min-w-0">
          <p class="text-xs font-bold text-text-main truncate">{{ o.cardName }}</p>
          <p class="text-[11px] text-text-main">{{ o.port }} · {{ o.deviceName }}</p>
          <p class="text-[10px] font-mono text-text-muted break-all">{{ o.path }}</p>
          <p class="text-[10px] font-mono text-brand-primary mt-0.5">{{ t('clientDashboard.currentPcm', { pcm: o.pcm }) }}</p>
          <span
            v-if="usedByOther(o)"
            class="inline-block mt-1 px-1.5 py-0.5 bg-danger/10 border border-danger/20 text-danger text-[10px] font-semibold rounded"
          >{{ t('clientDashboard.inUseBy', { name: o.inUseBy!.name }) }}</span>
        </div>
      </label>
    </div>

    <div v-if="modelValue" class="p-3 rounded-xl bg-inset border border-line space-y-2">
      <div class="flex items-center gap-3">
        <button
          type="button"
          data-test="test-tone"
          class="px-3 py-1.5 rounded-lg border border-line bg-brand-surface text-xs font-semibold text-text-main hover:bg-line disabled:opacity-50"
          :disabled="tone.state === 'playing'"
          @click="playTone"
        >
          <span class="material-symbols-outlined text-[0.95rem] align-middle" aria-hidden="true">graphic_eq</span>
          {{ tone.state === 'playing' ? t('clientDashboard.tonePlaying') : t('clientDashboard.testTone') }}
        </button>
        <span
          v-if="tone.message"
          :class="tone.state === 'failed' ? 'text-danger' : 'text-success'"
          class="text-[11px]"
          role="status"
        >{{ tone.message }}</span>
      </div>
      <label class="flex items-center gap-2 text-xs text-text-main" :class="tone.state !== 'played' ? 'opacity-60' : ''">
        <input
          type="checkbox"
          :checked="confirmed"
          :disabled="tone.state !== 'played'"
          class="accent-brand-primary"
          @change="emit('update:confirmed', ($event.target as HTMLInputElement).checked)"
        />
        {{ t('clientDashboard.confirmHeard', { zone: zoneName || t('clientDashboard.thisZone') }) }}
      </label>
      <p v-if="tone.state !== 'played'" class="text-[10px] text-text-muted">{{ t('clientDashboard.confirmHeardHint') }}</p>
    </div>
  </div>
</template>
