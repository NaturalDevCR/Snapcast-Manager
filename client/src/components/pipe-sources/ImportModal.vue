<script setup lang="ts">
// Task 40: extracted from PipeSources.vue -- the third slice of
// decomposing that view onto smaller, self-contained child components
// (Task 38 did ServerConfig.vue's Snapshots tab, Task 39 did this same
// view's Logs modal; see .superpowers/sdd/task-40-brief.md).
//
// Trigger ("Import Existing") lives in the parent's header toolbar,
// outside this component's own markup -- same shape as Task 39's
// viewLogs(pipe) trigger. Unlike that modal though, this one's open
// doesn't need any argument from the parent (no "which pipe"), so a
// v-model boolean would have been sufficient here. Kept the same
// defineExpose'd open() + template-ref pattern anyway for consistency
// with LogsModal.vue -- same directory, same "child owns its own
// visibility and imperatively kicks off its own fetch on open" shape,
// and it keeps the parent's call site a one-line `?.open()` instead of
// introducing a second wiring convention in this directory for no
// concrete benefit.
//
// Self-sufficient otherwise: talks to `store` (the pipe-sources Pinia
// store) and `uiStore` (the UI/toast store) directly, no prop-drilling
// needed for either.
import { ref, computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { Dialog, DialogPanel, TransitionChild, TransitionRoot } from '@headlessui/vue';
import {
  usePipeSourcesStore,
  type DiscoveredPipe,
  type AdoptInput,
  type PipeSourceType,
} from '../../stores/pipeSources';
import { useUIStore } from '../../stores/ui';
import EmptyState from '../ui/EmptyState.vue';

const emit = defineEmits<{ imported: [{ snapserverConfigChanged: boolean }] }>();

const { t } = useI18n({ useScope: 'global' });
const store = usePipeSourcesStore();
const uiStore = useUIStore();

const showImportModal = ref(false);
const discovering = ref(false);
const discovered = ref<DiscoveredPipe[]>([]);

type ImportForm = {
  type: PipeSourceType;
  url: string;
  reconnect: boolean;
  reconnectStreamed: boolean;
  reconnectAtEof: boolean;
  reconnectDelayMax: number;
  adopting: boolean;
  adopted: boolean;
};

const importForms = ref<Record<string, ImportForm>>({});

async function open() {
  showImportModal.value = true;
  discovering.value = true;
  discovered.value = [];
  importForms.value = {};
  try {
    discovered.value = await store.discoverPipes();
    for (const d of discovered.value) {
      const svc = d.existingService;
      importForms.value[d.fifoPath] = {
        type: d.detectedType,
        url: svc?.url ?? '',
        reconnect: svc?.reconnect ?? true,
        reconnectStreamed: svc?.reconnectStreamed ?? true,
        reconnectAtEof: svc?.reconnectAtEof ?? true,
        reconnectDelayMax: svc?.reconnectDelayMax ?? 30,
        adopting: false,
        adopted: false,
      };
    }
  } catch (err: any) {
    uiStore.showToast(err.message || t('pipeSources.discoveryFailed'), 'error');
  } finally {
    discovering.value = false;
  }
}

async function adoptPipe(d: DiscoveredPipe) {
  const f = importForms.value[d.fifoPath];
  if (!f) return;
  if (f.type === 'radio' && !f.url.trim()) {
    uiStore.showToast(t('pipeSources.urlRequired'), 'error');
    return;
  }
  f.adopting = true;
  try {
    const input: AdoptInput = {
      name: d.name,
      type: f.type,
      url: f.url.trim(),
      reconnect: f.reconnect,
      reconnectStreamed: f.reconnectStreamed,
      reconnectAtEof: f.reconnectAtEof,
      reconnectDelayMax: f.reconnectDelayMax,
      idleThreshold: d.idleThreshold,
      enabled: true,
      existingServiceName: d.existingService?.name,
      fifoPath: d.fifoPath,
    };
    const pipe = await store.adoptPipe(input);
    // An imported source keeps its FIFO only when the path already matches.
    emit('imported', { snapserverConfigChanged: pipe.fifoPath !== d.fifoPath });
    f.adopted = true;
    uiStore.showToast(t('pipeSources.importedToast', { name: d.name }), 'success');
  } catch (err: any) {
    uiStore.showToast(err.message || t('pipeSources.importFailed'), 'error');
  } finally {
    f.adopting = false;
  }
}

const discoveredWithForms = computed(() =>
  discovered.value
    .map(d => ({ d, f: importForms.value[d.fifoPath] }))
    .filter((x): x is { d: DiscoveredPipe; f: ImportForm } => x.f !== undefined)
);

const pendingDiscovered = computed(() => discoveredWithForms.value.filter(({ f }) => !f.adopted).map(({ d }) => d));

defineExpose({ open });
</script>

<template>
  <TransitionRoot as="template" :show="showImportModal">
    <Dialog as="div" class="relative z-50" @close="showImportModal = false">
      <TransitionChild
        as="template"
        enter="ease-out duration-300"
        enter-from="opacity-0"
        enter-to="opacity-100"
        leave="ease-in duration-200"
        leave-from="opacity-100"
        leave-to="opacity-0"
      >
        <div class="fixed inset-0 bg-black/75 backdrop-blur-sm" />
      </TransitionChild>

      <div class="fixed inset-0 z-10 flex items-start justify-center p-4 pt-16 overflow-y-auto">
        <TransitionChild
          as="template"
          enter="ease-out duration-300"
          enter-from="opacity-0 scale-95"
          enter-to="opacity-100 scale-100"
          leave="ease-in duration-200"
          leave-from="opacity-100 scale-100"
          leave-to="opacity-0 scale-95"
        >
          <DialogPanel class="bg-brand-surface border border-line rounded-xl w-full max-w-2xl shadow-2xl mb-8">
        <div class="flex items-center justify-between px-6 py-4 border-b border-line">
          <div>
            <h3 class="text-base font-bold text-text-main">{{ t('pipeSources.importTitle') }}</h3>
            <p class="text-xs text-text-muted mt-0.5">{{ t('pipeSources.importSubtitle') }}</p>
          </div>
          <button @click="showImportModal = false" class="text-text-muted hover:text-text-main transition min-w-[40px] min-h-[40px] flex items-center justify-center" :aria-label="t('pipeSources.importCloseLabel')">
            <span class="material-symbols-outlined">close</span>
          </button>
        </div>

        <div class="p-6 space-y-4">
          <div v-if="discovering" class="text-center py-8 text-text-muted text-sm">
            <span class="material-symbols-outlined animate-spin inline-block mr-2 text-[1.2rem]">refresh</span>
            {{ t('pipeSources.importScanning') }}
          </div>
          <div v-else-if="discovered.length === 0" class="text-sm">
            <EmptyState icon="check_circle" :title="t('pipeSources.importNone')" />
          </div>
          <div v-else-if="pendingDiscovered.length === 0" class="text-center py-8 text-text-muted text-sm">
            <span class="material-symbols-outlined text-3xl block mb-2 text-success">check_circle</span>
            {{ t('pipeSources.importAllDone') }}
          </div>

          <div v-for="{ d, f } in discoveredWithForms" :key="d.fifoPath" class="border border-line rounded-lg overflow-hidden">
            <!-- Item header -->
            <div :class="['px-4 py-3 flex items-center justify-between', f.adopted ? 'bg-success/10' : 'bg-inset']">
              <div>
                <div class="flex items-center gap-2">
                  <span class="font-semibold text-sm text-text-main">{{ d.name }}</span>
                  <span :class="['px-2 py-0.5 rounded-full text-[10px] font-semibold', f.type === 'mpd' ? 'bg-info/20 text-info' : 'bg-brand-primary/20 text-brand-primary-text']">
                    {{ f.type === 'mpd' ? 'MPD' : 'Radio' }}
                  </span>
                  <span v-if="f.adopted" class="text-xs text-success font-medium">{{ t('pipeSources.importDone') }}</span>
                </div>
                <span class="text-xs font-mono text-text-muted">{{ d.fifoPath }}</span>
              </div>
              <div v-if="d.existingService" class="text-right">
                <span class="text-xs text-text-muted">{{ d.existingService.name }}</span>
                <span :class="['ml-2 px-1.5 py-0.5 rounded text-[10px] font-semibold', d.existingService.isActive ? 'bg-success/20 text-success' : 'bg-line text-text-main']">
                  {{ d.existingService.isActive ? t('pipeSources.importUnitActive') : t('pipeSources.importUnitInactive') }}
                </span>
              </div>
            </div>

            <!-- Form -->
            <div v-if="!f.adopted" class="px-4 py-4 space-y-3">
              <!-- Type override -->
              <div class="flex gap-2">
                <button @click="f.type = 'radio'"
                  :class="['flex-1 py-1.5 rounded border text-xs font-medium transition', f.type === 'radio' ? 'border-brand-primary bg-brand-primary/20 text-brand-primary-text' : 'border-line bg-inset text-text-muted hover:border-line']">
                  Radio
                </button>
                <button @click="f.type = 'mpd'"
                  :class="['flex-1 py-1.5 rounded border text-xs font-medium transition', f.type === 'mpd' ? 'border-info bg-info/20 text-info' : 'border-line bg-inset text-text-muted hover:border-line']">
                  MPD
                </button>
              </div>

              <!-- Radio fields -->
              <template v-if="f.type === 'radio'">
                <div>
                  <label class="block text-xs text-text-muted mb-1">{{ t('pipeSources.importUrl') }} <span class="text-danger">*</span></label>
                  <input v-model="f.url" type="url" placeholder="https://…/radio.mp3"
                    class="w-full bg-inset border border-line rounded px-3 py-2 text-sm text-text-main font-mono focus:border-brand-primary focus:outline-none" />
                  <p v-if="d.existingService?.url" class="text-[10px] text-text-muted mt-1">{{ t('pipeSources.importUrlDetected') }}</p>
                </div>
                <div class="flex flex-wrap gap-x-4 gap-y-2 items-center">
                  <label class="flex items-center gap-1.5 cursor-pointer text-xs text-text-main">
                    <input type="checkbox" v-model="f.reconnect" class="rounded border-line bg-inset text-brand-primary-text" />
                    reconnect
                  </label>
                  <label class="flex items-center gap-1.5 cursor-pointer text-xs text-text-main">
                    <input type="checkbox" v-model="f.reconnectStreamed" class="rounded border-line bg-inset text-brand-primary-text" />
                    reconnect_streamed
                  </label>
                  <label class="flex items-center gap-1.5 cursor-pointer text-xs text-text-main">
                    <input type="checkbox" v-model="f.reconnectAtEof" class="rounded border-line bg-inset text-brand-primary-text" />
                    reconnect_at_eof
                  </label>
                  <div class="flex items-center gap-2 text-xs text-text-muted">
                    delay_max
                    <input v-model.number="f.reconnectDelayMax" type="number" min="1" max="300"
                      class="w-16 bg-inset border border-line rounded px-2 py-1 text-text-main focus:border-brand-primary focus:outline-none" />s
                  </div>
                </div>
              </template>

              <!-- MPD info -->
              <div v-else class="text-xs text-info bg-info/5 border border-info/20 rounded p-3">
                {{ t('pipeSources.importMpdHint') }}
              </div>

              <div class="flex justify-end">
                <button @click="adoptPipe(d)" :disabled="f.adopting"
                  class="px-4 py-2 bg-brand-primary hover:bg-brand-primary text-white text-sm rounded font-medium transition disabled:opacity-50 flex items-center gap-2">
                  <span v-if="f.adopting" class="material-symbols-outlined animate-spin text-[1rem]">refresh</span>
                  {{ f.adopting ? t('pipeSources.importing') : t('pipeSources.import') }}
                </button>
              </div>
            </div>
          </div>
        </div>

            <div class="px-6 py-4 border-t border-line flex justify-end">
              <button @click="showImportModal = false" class="px-4 py-2 border border-line bg-inset text-text-main rounded hover:bg-line text-sm transition">
                {{ t('pipeSources.close') }}
              </button>
            </div>
          </DialogPanel>
        </TransitionChild>
      </div>
    </Dialog>
  </TransitionRoot>
</template>
