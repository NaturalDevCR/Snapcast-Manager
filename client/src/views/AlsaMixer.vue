<script setup lang="ts">
// ALSA mixer page (/client/mixer): one tab per sound card with every
// playback control, like alsamixer's playback view. Changes apply at once;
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

const { t } = useI18n({ useScope: 'global' });
const route = useRoute();
const router = useRouter();
const store = useAlsaMixerStore();
const uiStore = useUIStore();

const loading = ref(false);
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
  try {
    await store.fetchControls(card.id);
    loadError.value = '';
  } catch (err: any) {
    store.controls = [];
    loadError.value = err.message;
  }
}

async function reload() {
  loading.value = true;
  try {
    await store.fetchCards();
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

      <template v-if="store.cards.length > 0">
        <div class="flex gap-2 overflow-x-auto pb-1" role="tablist" :aria-label="t('mixer.cards')">
          <button
            v-for="card in store.cards"
            :key="card.id"
            type="button"
            role="tab"
            :aria-selected="selectedCard?.id === card.id"
            :data-test="`card-tab-${card.id}`"
            :class="[
              'flex-shrink-0 text-left px-3 py-2 rounded-xl border transition-colors',
              selectedCard?.id === card.id
                ? 'border-brand-primary/50 bg-brand-primary/10'
                : 'border-line bg-inset hover:bg-line',
            ]"
            @click="selectCard(card)"
          >
            <span class="block text-xs font-bold text-text-main">{{ card.name }}</span>
            <span class="block text-[10px] font-mono text-text-muted">{{ card.port ?? `hw:${card.number}` }} · {{ card.id }}</span>
          </button>
        </div>

        <p v-if="selectedCard && store.controls.length === 0 && !loadError" class="text-sm text-text-muted italic">
          {{ t('mixer.noControls') }}
        </p>
        <div class="grid grid-cols-1 gap-3 lg:grid-cols-2">
          <MixerControlRow
            v-for="control in store.controls"
            :key="`${control.name},${control.index}`"
            :control="control"
            @change="apply"
          />
        </div>
        <p class="text-xs text-text-muted">{{ t('mixer.savedNote') }}</p>
      </template>
    </div>
  </Layout>
</template>
