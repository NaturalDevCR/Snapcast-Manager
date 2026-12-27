<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { fetchApi } from '../utils/api';
import Button from './ui/Button.vue';
import Card from './Card.vue';

interface Status {
  port: number;
  enabled: boolean;
  direct: boolean;
  failed: boolean;
  certificate?: string;
  fingerprint?: string;
  expires?: string;
}

const { t, locale } = useI18n({ useScope: 'global' });
const label = (key: string) => t('security.https.' + key);
const status = ref<Status>();
const port = ref<number | ''>('');
const busy = ref(false);
const error = ref('');
const url = computed(() => {
  if (!status.value?.enabled) return '';
  const target = new URL(window.location.pathname, window.location.origin);
  target.protocol = 'https:';
  target.port = String(status.value.port);
  return target.href;
});
async function update(enabled?: boolean) {
  if (busy.value) return;
  busy.value = true;
  error.value = '';
  try {
    status.value = await fetchApi<Status>(
      '/system/https',
      enabled === undefined
        ? {}
        : {
            method: 'PUT',
            body: JSON.stringify({ enabled, port: port.value }),
          },
    );
    port.value = status.value.port;
  } catch (e) {
    error.value = e instanceof Error && e.message === 'HTTPS_PORT_BUSY' ? 'portBusy' : 'failure';
  } finally {
    busy.value = false;
  }
}
onMounted(() => update());
</script>
<template>
  <Card :title="label('title')" class="text-sm text-text-main">
    <template #icon
      ><span class="material-symbols-outlined" aria-hidden="true">https</span></template
    >
    <div class="space-y-3">
      <p class="text-text-muted">{{ label('intro') }}</p>
      <template v-if="status">
        <form
          v-if="!status.enabled"
          class="flex flex-wrap items-end gap-3"
          @submit.prevent="update(true)"
        >
          <label class="text-xs font-semibold text-text-muted"
            >{{ label('port') }}
            <input
              v-model.number="port"
              type="number"
              min="1024"
              max="65535"
              required
              :disabled="busy"
              class="block mt-1 w-32 rounded-xl border border-line bg-inset px-3 py-2.5 text-sm text-text-main"
            />
          </label>
          <Button type="submit" :loading="busy">{{ label('enable') }}</Button>
        </form>
        <template v-else>
          <p role="status" class="font-semibold text-success">
            {{ label('active') }} · {{ status.port }}
          </p>
          <p class="text-text-muted">{{ label('trust') }}</p>
          <div class="space-y-1 rounded-xl border border-line bg-inset p-3 text-xs">
            <p class="text-text-muted">SHA-256</p>
            <code class="block break-all select-all">{{ status.fingerprint }}</code>
            <p v-if="status.expires" class="text-text-muted">
              {{ label('expires') }} · {{ new Date(status.expires).toLocaleDateString(locale) }}
            </p>
          </div>
          <div class="flex flex-wrap items-center gap-4 font-semibold text-brand-primary-text">
            <a
              v-if="!status.direct"
              :href="url"
              target="_blank"
              rel="noopener noreferrer"
              class="break-all underline"
              >{{ url }}</a
            >
            <a
              v-if="status.certificate"
              :href="
                'data:application/x-x509-ca-cert;charset=utf-8,' +
                encodeURIComponent(status.certificate)
              "
              download="snapcast-manager.crt"
              class="underline"
              >{{ label('download') }}</a
            >
          </div>
          <p class="text-text-muted">{{ label(status.direct ? 'direct' : 'session') }}</p>
        </template>
        <Button
          v-if="!status.direct && (status.enabled || status.failed)"
          variant="secondary"
          :disabled="busy"
          @click="update(false)"
          >{{ label('disable') }}</Button
        >
      </template>
      <p v-if="error || status?.failed" role="alert" class="text-danger">
        {{ label(error || 'failedStart') }}
      </p>
      <Button v-if="!status && error" variant="secondary" :loading="busy" @click="update()">{{
        label('retry')
      }}</Button>
    </div>
  </Card>
</template>
