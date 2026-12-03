<script setup lang="ts">
// ALSA mixer page (/client/mixer): a list of sound cards, each named after
// the snapclient instances that play on it, and every playback control of
// the selected one, like alsamixer's playback view. Changes apply at once;
// the server stores them for the next boot. See
// docs/superpowers/specs/2026-12-03-alsa-mixer-design.md.
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRoute, useRouter } from 'vue-router';
import Layout from '../components/Layout.vue';
import PageHeader from '../components/ui/PageHeader.vue';
import Button from '../components/ui/Button.vue';
import EmptyState from '../components/ui/EmptyState.vue';
import MixerControlRow from '../components/mixer/MixerControlRow.vue';
import { useAlsaMixerStore, type MixerCard, type MixerChange } from '../stores/alsaMixer';
import { useUIStore } from '../stores/ui';
import { useSnapclientInstancesStore, type SnapclientInstance } from '../stores/snapclientInstances';

const { t } = useI18n({ useScope: 'global' });
const route = useRoute();
const router = useRouter();
const store = useAlsaMixerStore();
const uiStore = useUIStore();
const instanceStore = useSnapclientInstancesStore();

// An instance reports its card as a number (physical port) or as the ID
// or number in its saved name (legacy).
function instancesOn(card: MixerCard): SnapclientInstance[] {
  return instanceStore.instances.filter(i => i.mixerCard !== null && (i.mixerCard === card.id || i.mixerCard === String(card.number)));
}
function cardLabel(card: MixerCard): string {
  const names = instancesOn(card).map(i => i.name).join(', ');
  return `${names || t('mixer.noInstance')} — ${card.port ?? `hw:${card.number}`} · ${card.id}`;
}
const selectedInstances = computed(() => (selectedCard.value ? instancesOn(selectedCard.value) : []));

const loading = ref(false);
// Hides "no playback controls" while a card's controls are still loading.
const controlsLoading = ref(false);
const loadError = ref('');

// `?card=` takes a card ID (A_1) or number (as instances report it).
const selectedCard = computed<MixerCard | null>(() => {
  const q = typeof route.query.card === 'string' ? route.query.card : '';
  return store.cards.find(c => c.id === q || String(c.number) === q) ?? store.cards[0] ?? null;
});

async function loadControls() {
  const card = selectedCard.value;
  if (!card) {
    store.controls = [];
    return;
  }
  controlsLoading.value = true;
  try {
    await store.fetchControls(card.id);
    loadError.value = '';
  } catch (err: any) {
    store.controls = [];
    loadError.value = err.message;
  } finally {
    controlsLoading.value = false;
  }
}

async function reload() {
  loading.value = true;
  try {
    await Promise.all([store.fetchCards(), instanceStore.fetchInstances()]);
    loadError.value = '';
    await loadControls();
  } catch (err: any) {
    loadError.value = err.message;
  } finally {
    loading.value = false;
  }
}

function selectCard(card: MixerCard) {
  router.replace({ query: { ...route.query, card: card.id } });
}

function selectCardId(id: string) {
  const card = store.cards.find(c => c.id === id);
  if (card) selectCard(card);
}

watch(() => selectedCard.value?.id, (id, old) => {
  if (id !== old) void loadControls();
});

async function apply(change: MixerChange) {
  const card = selectedCard.value;
  if (!card) return;
  try {
    await store.setControl(card.id, change);
  } catch (err: any) {
    uiStore.showToast(t('mixer.writeFailed', { error: err.message }), 'error');
    await loadControls();
  }
}

// Pick up changes made in a terminal (alsamixer) when the tab regains focus.
function onFocus() {
  if (!loading.value) void loadControls();
}
onMounted(() => {
  void reload();
  window.addEventListener('focus', onFocus);
});
onBeforeUnmount(() => window.removeEventListener('focus', onFocus));
</script>

<template>
  <Layout>
    <div class="space-y-6">
      <PageHeader :title="t('mixer.title')" :description="t('mixer.description')">
        <template #actions>
          <Button variant="subtle" :loading="loading" @click="reload">
            <span v-if="!loading" class="material-symbols-outlined text-[1.1rem]" aria-hidden="true">refresh</span>
            {{ t('mixer.refresh') }}
          </Button>
        </template>
      </PageHeader>

      <div v-if="loadError" class="p-3 rounded-xl bg-danger/10 border border-danger/20 text-sm text-danger" data-test="load-error">
        {{ loadError }}
        <p class="mt-1 text-xs text-text-muted">{{ t('mixer.needsAlsaUtils') }}</p>
      </div>

      <div v-if="!loading && store.cards.length === 0 && !loadError" class="rounded-2xl border border-line bg-inset">
        <EmptyState icon="volume_off" :title="t('mixer.noCards')" :description="t('mixer.noCardsDescription')" />
      </div>

      <div v-if="store.cards.length > 0" class="grid grid-cols-1 gap-4 lg:grid-cols-[18rem_minmax(0,1fr)]">
        <!-- Small screens: one dropdown instead of a long list. -->
        <label class="lg:hidden block">
          <span class="text-[10px] font-semibold text-text-muted uppercase tracking-wider block mb-1.5">{{ t('mixer.cards') }}</span>
          <select
            data-test="card-select"
            class="w-full bg-inset border border-line rounded-xl px-3 py-2.5 text-sm text-text-main focus:outline-none focus:border-brand-primary/50"
            :value="selectedCard?.id"
            @change="selectCardId(($event.target as HTMLSelectElement).value)"
          >
            <option v-for="card in store.cards" :key="card.id" :value="card.id">{{ cardLabel(card) }}</option>
          </select>
        </label>

        <div class="hidden lg:flex flex-col gap-2" role="tablist" aria-orientation="vertical" :aria-label="t('mixer.cards')">
          <button
            v-for="card in store.cards"
            :key="card.id"
            type="button"
            role="tab"
            :aria-selected="selectedCard?.id === card.id"
            :data-test="`card-tab-${card.id}`"
            :class="[
              'text-left px-3 py-2.5 rounded-xl border transition-colors',
              selectedCard?.id === card.id
                ? 'border-brand-primary/50 bg-brand-primary/10'
                : 'border-line bg-inset hover:bg-line',
            ]"
            @click="selectCard(card)"
          >
            <span v-if="instancesOn(card).length" class="block text-sm font-bold text-text-main">{{ instancesOn(card).map(i => i.name).join(', ') }}</span>
            <span v-else class="block text-sm italic text-text-muted">{{ t('mixer.noInstance') }}</span>
            <span class="block text-[11px] text-text-muted truncate">{{ card.name }}</span>
            <span class="block text-[10px] font-mono text-text-muted">{{ card.port ?? `hw:${card.number}` }} · {{ card.id }}</span>
            <span
              v-for="inst in instancesOn(card).filter(i => i.notes)"
              :key="inst.id"
              class="block mt-1 text-[11px] text-text-muted line-clamp-2"
            >{{ inst.notes }}</span>
          </button>
        </div>

        <div class="space-y-3 min-w-0 lg:sticky lg:top-4 lg:self-start">
          <div v-if="selectedCard" class="p-3 rounded-xl bg-inset border border-line space-y-1" data-test="card-summary">
            <p class="text-sm font-bold text-text-main">
              <template v-if="selectedInstances.length">{{ t('mixer.usedBy', { names: selectedInstances.map(i => i.name).join(', ') }) }}</template>
              <span v-else class="italic font-normal text-text-muted">{{ t('mixer.noInstance') }}</span>
            </p>
            <p class="text-[11px] font-mono text-text-muted">{{ selectedCard.name }} · {{ selectedCard.port ?? `hw:${selectedCard.number}` }} · {{ selectedCard.id }}</p>
            <p
              v-for="inst in selectedInstances.filter(i => i.notes)"
              :key="inst.id"
              class="text-xs text-text-main whitespace-pre-line break-words"
            >{{ inst.notes }}</p>
          </div>

          <p v-if="selectedCard && store.controls.length === 0 && !loadError && !controlsLoading" class="text-sm text-text-muted italic">
            {{ t('mixer.noControls') }}
          </p>
          <div class="grid grid-cols-1 gap-3 xl:grid-cols-2">
            <MixerControlRow
              v-for="control in store.controls"
              :key="`${control.name},${control.index}`"
              :control="control"
              @change="apply"
            />
          </div>
          <p class="text-xs text-text-muted">{{ t('mixer.savedNote') }}</p>
        </div>
      </div>
    </div>
  </Layout>
</template>
