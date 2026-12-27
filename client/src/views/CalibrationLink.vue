<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { useSnapclientInstancesStore } from '../stores/snapclientInstances';
import { useDspStore } from '../stores/dsp';
import type { SnapcastGetStatusResult } from '@shared/snapcast';
import { playThroughServer, PLAYBACK_SESSION_MS } from '../calibration/playback';
import { fetchApi } from '../utils/api';
import { managerOrigin, snapId, type Change, type LinkRequest } from '../calibration/link';
import Button from '../components/ui/Button.vue';
import AlignmentSummary from '../calibration/AlignmentSummary.vue';

const { t } = useI18n();
const label = (key: string) => t('calibration.' + key);
const instances = useSnapclientInstancesStore();
const dsp = useDspStore();
const available = computed(() => instances.instances.filter((z) => z.dsp?.enabled));
const playback = ref(false);
const clients = ref<{ id: string; name: string; ip?: string }[]>([]);
let abortSweep: (() => void) | undefined;
let sessionTimer: number | undefined;
async function listClients() {
  try {
    const result = await fetchApi<{ status: SnapcastGetStatusResult }>('/snapcast/status');
    clients.value = result.status.server.groups.flatMap((g) =>
      g.clients
        .filter((c) => c.connected)
        .map((c) => ({
          id: c.id,
          ip: c.host?.ip,
          name: (c.config.name || c.host.name) + ' · ' + c.id,
        })),
    );
    if (!clients.value.length) status.value = label('noClients');
  } catch {
    status.value = label('snapserverUnavailable');
  }
}
function grant() {
  if (!channel || !selected.value.length || connected.value) return;
  const shared = clients.value.filter((c) => selected.value.includes(c.id));
  connected.value = true;
  abortSweep = playThroughServer(
    channel,
    shared.map((c) => c.id),
    (key) => (status.value = label(key)),
    leave,
  );
  sessionTimer = window.setTimeout(leave, PLAYBACK_SESSION_MS);
  channel.postMessage(shared.map((c) => ({ ...c, clientId: c.id })));
}
const selected = ref<string[]>([]);
const origin = ref('');
const connected = ref(false);
const saving = ref(false);
const status = ref('');
const pending = ref<Change[]>([]);
const aligning = computed(() => pending.value.some((item) => item.alignment));
let channel: MessagePort | undefined;
let reply: MessagePort | undefined;
let expiry: number | undefined;

function finish(ok: boolean) {
  clearTimeout(expiry);
  reply?.postMessage(ok ? [] : false);
  reply?.close();
  reply = undefined;
  pending.value = [];
}
function leave() {
  abortSweep?.();
  clearTimeout(sessionTimer);
  finish(false);
  channel?.postMessage('disconnect');
  channel?.close();
  channel = undefined;
  connected.value = false;
  origin.value = '';
}
async function save() {
  if (saving.value || !reply || !pending.value.length) return;
  clearTimeout(expiry);
  saving.value = true;
  try {
    await fetchApi('/dsp/calibration/apply', {
      method: 'POST',
      body: JSON.stringify({ zones: pending.value }),
    });
    status.value = label(aligning.value ? 'alignedDone' : 'done');
    finish(true);
  } catch (error) {
    status.value = (error as Error).message;
    finish(false);
  } finally {
    saving.value = false;
  }
}
function share() {
  if (!channel || !selected.value.length) return;
  const outputs = available.value
    .filter((z) => selected.value.includes(z.id))
    .map((z) => ({ id: z.id, name: z.name, clientId: snapId(z), supportsAlignment: true }));
  const allowed = new Set(outputs.map((z) => z.id));
  connected.value = true;
  channel.onmessage = async (event) => {
    if (event.data === 'disconnect') return leave();
    const response = event.ports[0];
    if (!response) return;
    try {
      const request: LinkRequest = event.data;
      if (reply || !connected.value) throw Error('changed');
      const ids = request.action === 'read' ? request.ids : request.zones.map((z) => z.id);
      if (
        !ids.length ||
        !Array.isArray(ids) ||
        new Set(ids).size !== ids.length ||
        ids.some((id) => !allowed.has(id))
      )
        throw Error('changed');
      if (request.action === 'read') {
        const views = await Promise.all(
          ids.map(async (id) => {
            const [view, live] = await Promise.all([dsp.fetchInstance(id), dsp.fetchLive(id)]);
            if (!view.enabled || !live.running || live.mute !== false) throw Error('changed');
            return { instanceId: view.instanceId, enabled: view.enabled, settings: view.settings };
          }),
        );
        if (!connected.value) throw Error('linkLost');
        status.value = '';
        response.postMessage(views);
        response.close();
        return;
      }
      if (
        request.action !== 'apply' ||
        request.zones.some(
          (zone) =>
            (zone.alignment !== undefined &&
              (!zone.alignment ||
                !Number.isFinite(zone.alignment.delayMs) ||
                zone.alignment.delayMs < 0 ||
                zone.alignment.delayMs > 40 ||
                typeof zone.alignment.flip !== 'boolean' ||
                (zone.alignment.allpass !== undefined &&
                  (!Number.isFinite(zone.alignment.allpass.freq) ||
                    !Number.isFinite(zone.alignment.allpass.q))))) ||
            !Array.isArray(zone.bands) ||
            zone.bands.length > 5 ||
            zone.bands.some(
              (band) =>
                ![band.freq, band.q, band.gain].every(Number.isFinite) ||
                band.type !== 'peaking' ||
                band.gain >= 0 ||
                band.gain < -6,
            ),
        )
      )
        throw Error('changed');
      pending.value = request.zones;
      reply = response;
      expiry = window.setTimeout(() => finish(false), 120000);
    } catch {
      status.value = label('changed');
      response.postMessage(false);
      response.close();
    }
  };
  channel.postMessage(outputs);
}
function handshake(event: MessageEvent) {
  if (
    channel ||
    !window.opener ||
    event.source !== window.opener ||
    !['calibration-link', 'calibration-playback'].includes(event.data) ||
    !event.ports[0]
  )
    return;
  try {
    origin.value = managerOrigin(event.origin);
    playback.value = event.data === 'calibration-playback';
    if (playback.value) void listClients();
    else void instances.fetchInstances();
    channel = event.ports[0];
    channel.onmessage = ({ data }) => {
      if (data === 'disconnect') leave();
    };
    window.opener = null;
  } catch {
    status.value = label('badManager');
  }
}
onMounted(() => {
  window.addEventListener('message', handshake);
  window.addEventListener('pagehide', leave);
  // A readiness signal only. All data goes through the approved private port.
  window.opener?.postMessage('calibration-ready', '*');
});
onBeforeUnmount(() => {
  window.removeEventListener('message', handshake);
  window.removeEventListener('pagehide', leave);
  leave();
});
</script>
<template>
  <main class="theme-client min-h-screen bg-brand-bg px-6 py-10 text-sm text-text-main">
    <div class="mx-auto max-w-lg space-y-5 rounded-xl border border-line bg-brand-surface p-6">
      <h1 class="text-xl font-semibold">{{ label(playback ? 'serverTitle' : 'link') }}</h1>
      <template v-if="origin">
        <strong class="block break-all text-brand-primary-text">{{ origin }}</strong>
        <p>
          {{
            label(
              playback
                ? connected
                  ? 'playGranted'
                  : 'grantHelp'
                : connected
                  ? 'linkedPeer'
                  : 'shareHelp',
            )
          }}
        </p>
        <label
          v-for="item in playback ? clients : available"
          :key="item.id"
          class="flex items-center gap-2"
        >
          <input v-model="selected" :disabled="connected" type="checkbox" :value="item.id" />
          {{ item.name }}
        </label>
        <Button
          v-if="!connected"
          :disabled="!selected.length"
          @click="playback ? grant() : share()"
          >{{ label(playback ? 'grant' : 'share') }}</Button
        >
        <template v-if="pending.length">
          <p>{{ label(aligning ? 'confirmAlignment' : 'confirm') }}</p>
          <div v-for="item in pending" :key="item.id">
            <strong>{{ available.find((z) => z.id === item.id)?.name }}</strong>
            <AlignmentSummary v-if="aligning" :change="item.alignment" />
            <p v-for="band in item.bands" :key="band.id">
              {{ band.freq }} Hz · {{ band.gain }} dB · Q {{ band.q }}
            </p>
          </div>
          <Button :loading="saving" @click="save">{{
            label(aligning ? 'saveAlignment' : 'apply')
          }}</Button>
          <Button variant="subtle" :disabled="saving" @click="finish(false)">{{
            label('reject')
          }}</Button>
        </template>
        <Button variant="secondary" :disabled="saving" @click="leave">{{
          label('disconnect')
        }}</Button>
      </template>
      <p v-else>{{ label('linkLost') }}</p>
      <p role="status">{{ status }}</p>
    </div>
  </main>
</template>
