<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { fetchApi } from '../utils/api';
import { useSystemStore } from '../stores/system';

type Channel = 'official' | 'beta';
type Package = 'snapserver' | 'snapclient';
interface Selection {
  channel: Channel;
  tag?: string;
}
interface Catalog {
  arch: string;
  distro: string;
  latestTag?: string;
  releases: { tag: string; notes: string }[];
}

const props = defineProps<{ pkg: Package }>();
const emit = defineEmits<{ finished: [] }>();
const { t } = useI18n();
const system = useSystemStore();
const channel = ref<Channel>('official');
const tag = ref('');
const busy = ref(false);
const error = ref('');
const success = ref(false);
const saved = ref<Selection>();
const catalog = ref<Catalog>();
const releases = computed(() => catalog.value?.releases ?? []);
const selected = computed(() =>
  tag.value ? releases.value.find((r) => r.tag === tag.value) : releases.value[0],
);
const ready = computed(() => !!saved.value && (channel.value === 'official' || !!selected.value));
const needsRetry = computed(() => !saved.value || (channel.value === 'beta' && !catalog.value));

function restore(selection: Selection) {
  channel.value = selection.channel;
  tag.value = selection.tag ?? '';
}

async function save() {
  const selection = {
    channel: channel.value,
    ...(channel.value === 'beta' && tag.value ? { tag: tag.value } : {}),
  };
  try {
    await fetchApi(`/system/snapcast-channels/${props.pkg}`, {
      method: 'POST',
      body: JSON.stringify(selection),
    });
    saved.value = selection;
  } catch (err) {
    if (saved.value) restore(saved.value);
    throw err;
  }
}

async function perform(action: () => Promise<void>) {
  busy.value = true;
  error.value = '';
  success.value = false;
  try {
    await action();
  } catch (err) {
    error.value = (err as Error).message;
  } finally {
    busy.value = false;
  }
}

async function load() {
  await perform(async () => {
    if (!saved.value) {
      const data = await fetchApi<Record<Package, Selection>>('/system/snapcast-channels');
      restore(data[props.pkg]);
      saved.value = data[props.pkg];
    }
    if (channel.value === 'beta') {
      catalog.value = undefined;
      catalog.value = await fetchApi<Catalog>(`/system/snapcast-releases/${props.pkg}`);
    }
    // Browsing an empty catalog must not overwrite a usable channel.
    if (ready.value && channel.value !== saved.value?.channel) await changeSelection();
  });
}

async function changeSelection() {
  await save();
  await system.checkAvailableVersion(props.pkg);
}

function changeChannel() {
  tag.value = '';
  return load();
}

function install() {
  if (!ready.value || busy.value || system.loading) return;
  return perform(async () => {
    await save();
    try {
      await system.updatePackage(props.pkg, false);
      success.value = true;
    } finally {
      emit('finished');
    }
  });
}

onMounted(load);
</script>

<template>
  <div class="space-y-3 pt-1">
    <label class="block text-xs font-semibold text-text-muted">
      {{ t('common.snapcastChannel') }}
      <select
        v-model="channel"
        :disabled="busy || system.loading || !saved"
        class="mt-1 w-full rounded-lg border border-line bg-brand-surface px-2.5 py-2 text-sm text-text-main"
        @change="changeChannel"
      >
        <option value="official">{{ t('common.snapcastOfficial') }}</option>
        <option value="beta">{{ t('common.snapcastBeta') }}</option>
      </select>
    </label>
    <template v-if="channel === 'beta'">
      <label class="block text-xs font-semibold text-text-muted">
        {{ t('common.snapcastVersion') }}
        <select
          v-model="tag"
          :disabled="busy || system.loading"
          class="mt-1 w-full rounded-lg border border-line bg-brand-surface px-2.5 py-2 text-sm text-text-main"
          @change="perform(changeSelection)"
        >
          <option v-if="tag && !selected" :value="tag" disabled>{{ tag }}</option>
          <option value="">{{ t('common.snapcastLatestBeta') }}</option>
          <option v-for="release in releases" :key="release.tag" :value="release.tag">
            {{ release.tag }}
          </option>
        </select>
      </label>
      <p v-if="catalog?.arch" class="text-xs text-text-muted">
        {{ catalog.arch }} · {{ catalog.distro }}
      </p>
      <p v-if="catalog && !releases.length" class="text-xs text-text-muted">
        {{ t('common.snapcastNoBeta') }}
      </p>
      <p v-else-if="catalog && tag && !selected" role="alert" class="text-xs text-danger">
        {{ t('common.snapcastMissingPin', { tag }) }}
      </p>
      <p v-else-if="selected" class="break-words text-xs text-text-muted">
        {{ selected.tag }}
        <span
          v-if="catalog?.latestTag && releases[0]?.tag !== catalog.latestTag"
          class="mt-1 block"
        >
          {{ t('common.snapcastOlderBuild', { tag: catalog.latestTag }) }}
        </span>
      </p>
      <details v-if="selected?.notes" class="text-xs">
        <summary>{{ t('common.snapcastChanges') }}</summary>
        <p class="mt-2 max-h-48 overflow-y-auto whitespace-pre-wrap break-words">
          {{ selected.notes }}
        </p>
      </details>
    </template>
    <p v-if="success" role="status" class="text-xs text-success">
      {{ t('common.snapcastInstalledVersion') }} ·
      {{ system.packageVersions[pkg] || selected?.tag || pkg }}
    </p>
    <p class="text-xs text-text-muted">{{ t('common.snapcastKeepConfig') }}</p>
    <p v-if="error" role="alert" class="text-xs text-danger">{{ error }}</p>
    <button
      type="button"
      :disabled="busy || system.loading || !ready"
      class="w-full rounded-lg border border-line bg-brand-surface px-3 py-2 text-sm font-semibold text-text-main hover:bg-line disabled:opacity-50 transition-colors"
      @click="install"
    >
      {{ t(channel === 'beta' ? 'common.snapcastInstallBeta' : 'common.snapcastInstallOfficial') }}
    </button>
    <button
      v-if="needsRetry && !busy"
      type="button"
      data-retry
      class="text-xs font-semibold text-brand-primary-text underline"
      :disabled="system.loading"
      @click="load"
    >
      {{ t('common.retry') }}
    </button>
  </div>
</template>
