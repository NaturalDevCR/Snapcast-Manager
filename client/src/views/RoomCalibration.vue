<script setup lang="ts">
import { computed, onMounted, onBeforeUnmount, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import type { ManagerDirectory } from '@shared/managerDiscovery';
import ManagerChoices from '../calibration/ManagerChoices.vue';
import { choices, recommendation } from '../calibration/discovery';
import LocalHttps from '../components/LocalHttps.vue';
import Layout from '../components/Layout.vue';
import Card from '../components/Card.vue';
import PageHeader from '../components/ui/PageHeader.vue';
import Button from '../components/ui/Button.vue';
import RoomEditor from '../calibration/RoomEditor.vue';
import AlignmentSummary from '../calibration/AlignmentSummary.vue';
import Comparison from '../calibration/Comparison.vue';
import type { Verification } from '../calibration/comparison';
import { align } from '../calibration/alignment';
import { measure, testMicrophone, type Take } from '../calibration/measure';
import { propose, relativeResponse, frequencies } from '../calibration/response';
import { zoneEnergy, roomEstimate } from '../calibration/acoustics';
import {
  snapId,
  useManagerLink,
  type Output,
  type MeasuredOutput,
  type Change,
} from '../calibration/link';
import { inventory, newRoom, loadPlan, validPlan } from '../calibration/room';
import { useSnapclientInstancesStore } from '../stores/snapclientInstances';
import { useSystemStore } from '../stores/system';
import { useDspStore } from '../stores/dsp';
import { fetchApi } from '../utils/api';

const { t, te } = useI18n({ useScope: 'global' });
const label = (key: string) => t('calibration.' + key);
const instances = useSnapclientInstancesStore();
const system = useSystemStore();
const useServer = ref(system.snapcastMode === 'client');
const serverAddress = ref('');
const {
  origin: serverOrigin,
  outputs: authorized,
  problem: serverProblem,
  connect: connectServer,
  disconnect: disconnectServer,
  play,
} = useManagerLink(true);
const address = ref('');
const { origin, outputs, problem, connect: link, disconnect, request } = useManagerLink();
const peerFor = (key: string) => outputs.value.find((item) => item.key === key);
const allOutputs = computed<Output[]>(() => [
  ...instances.instances,
  ...room.value.zones
    .filter((z) => z.id.startsWith('peer:') && !peerFor(z.id) && z.selected)
    .map((z) => ({ id: z.id, name: label('disconnectedZone') })),
  ...outputs.value.map((output) => ({
    id: output.key,
    name: output.name + ' · ' + new URL(origin.value).host,
    dsp: { enabled: true, status: 'active' as const },
  })),
]);
const dsp = useDspStore();
const storage = 'snapmanager.room.v1';
const room = ref(newRoom(label('room')));
const storageError = ref(false);
try {
  const saved = localStorage.getItem(storage);
  if (saved) room.value = loadPlan(saved);
} catch {
  storageError.value = true;
}
const zones = computed(() => room.value.zones.filter((z) => z.selected));
const linkedSelection = computed(() => zones.value.some((z) => peerFor(z.id)));
const zoneName = (id: string) =>
  allOutputs.value.find((z) => z.id === id)?.name ?? label('missing');
const playbackIds = computed(() => {
  const ids = new Map(outputs.value.map((item) => [item.key, item.clientId]));
  if (useServer.value)
    for (const instance of instances.instances) ids.set(instance.id, snapId(instance));
  return ids;
});
const missingApproval = computed(
  () =>
    useServer.value &&
    zones.value.some(
      (zone) => !authorized.value.some((c) => c.clientId === playbackIds.value.get(zone.id)),
    ),
);
const ready = computed(
  () =>
    !missingApproval.value &&
    validPlan(room.value) &&
    zones.value.length > 0 &&
    zones.value.every((z) =>
      allOutputs.value.some((item) => item.id === z.id && item.dsp?.enabled),
    ),
);

const mic = ref('');
const devices = ref<MediaDeviceInfo[]>([]);
const busy = ref(false);
const active = ref('');
const phase = ref('');
const error = ref('');
const message = ref('');
const peak = ref(0);
const individual = ref(true);
const alignMode = ref(false);
const timed = computed(() => alignMode.value && zones.value.length > 1);
const rolesValid = computed(
  () => zones.value.some((z) => z.subwoofer) && zones.value.some((z) => !z.subwoofer),
);
const crossover = ref<number | ''>('');
const separate = computed(
  () => timed.value || ((linkedSelection.value || individual.value) && zones.value.length > 1),
);
const reflections = ref(true);
const takes = ref<Record<string, Take>>({});
const verification = ref<Verification | null>(null);
let lastSeat = '';
const baseline = ref<MeasuredOutput[]>([]);
const needsHttps = !window.isSecureContext && window.location.protocol === 'http:';
const supported = window.isSecureContext && !!navigator.mediaDevices && !!window.AudioWorkletNode;
let controller: AbortController | undefined;

const measuredSeats = computed(() =>
  room.value.listeners
    .map((seat, index) => ({ seat, index, take: takes.value[seat.id] }))
    .filter(({ take }) => !!take),
);
const points = computed(() =>
  room.value.listeners
    .map((seat, i) => ({
      id: seat.id,
      name: 'M' + (i + 1) + ' ' + seat.name,
    }))
    .filter((point) => !verification.value || verification.value.before[point.id]),
);
const alignment = computed(() => {
  const measured = measuredSeats.value;
  if (verification.value || !timed.value || !measured.length) return null;
  return align(
    zones.value.map((z, i) => ({
      id: z.id,
      sub: !!z.subwoofer,
      settings: baseline.value[i]!.settings,
    })),
    measured.map(({ take }) => take!.timing!),
    crossover.value === '' ? undefined : crossover.value,
  );
});
const analysis = computed(() => {
  const seats = measuredSeats.value.map(({ seat }) => seat);
  if (verification.value || timed.value || !seats.length)
    return { results: [], combinedCurve: null };
  const measured = seats.map((seat) => takes.value[seat.id]!);
  const combined = measured.map((take) => take.combined);
  const energy = zones.value.map((zone, i) =>
    zoneEnergy(room.value, zone, seats, baseline.value[i]!.settings.crossover),
  );
  const sum = separate.value ? relativeResponse(combined, roomEstimate(energy)) : undefined;
  const common = roomEstimate(energy, true);
  const perZone = zones.value.map((zone, i) => {
    const source = baseline.value[i]!;
    const curves = separate.value ? measured.map((take) => take.individual[zone.id]!) : combined;
    const estimate = separate.value ? roomEstimate([energy[i]!]) : common;
    const allowed = frequencies.filter((_, index) => estimate[index] !== null);
    const range = allowed.length
      ? Math.round(allowed[0]!) + '–' + Math.round(allowed.at(-1)!) + ' Hz'
      : '';
    return {
      id: zone.id,
      name: zoneName(zone.id),
      equipment: inventory(zone, label('speaker')),
      before: source.settings,
      range,
      ...propose(curves, sum, source.settings.samplerate, estimate, reflections.value)!,
    };
  });
  return { results: perZone, combinedCurve: sum };
});
const results = computed(() => analysis.value.results);
const combinedCurve = computed(() => analysis.value.combinedCurve);
const hasCuts = computed(() => results.value.some((zone) => zone.bands.length));

function reset() {
  verification.value = null;
  lastSeat = '';
  takes.value = {};
  baseline.value = [];
  message.value = '';
  error.value = '';
}
watch(
  room,
  () => {
    reset();
    if (validPlan(room.value)) {
      try {
        localStorage.setItem(storage, JSON.stringify(room.value));
        storageError.value = false;
      } catch {
        storageError.value = true;
      }
    }
  },
  { deep: true },
);
watch([mic, individual, alignMode, useServer], reset);
watch(authorized, (current, previous) => {
  if (previous.length && !current.length) {
    controller?.abort();
    reset();
    error.value = label('linkLost');
  }
});
watch(outputs, (current, previous) => {
  if (!current.length && previous.some((item) => zones.value.some((z) => z.id === item.key))) {
    controller?.abort();
    reset();
    error.value = label('linkLost');
  }
});
const directory = ref<ManagerDirectory>({ available: false, local: [], managers: [], clients: [] });
const searching = ref(false);
const serverOptions = computed(() =>
  choices(
    directory.value,
    instances.instances.map((i) => i.host || ''),
    true,
    location.hostname,
  ),
);
const outputOptions = computed(() => {
  const ips = [
    ...directory.value.clients,
    ...authorized.value.flatMap((client) => (client.ip ? [client.ip] : [])),
  ];
  return choices(directory.value, ips, false, location.hostname);
});
function suggest(
  target: typeof address,
  activeOrigin: typeof origin,
  options: typeof serverOptions,
) {
  let previous = '';
  watch(options, (items) => {
    if (activeOrigin.value || busy.value || (target.value && target.value !== previous)) return;
    previous = recommendation(items);
    target.value = previous;
  });
}
suggest(serverAddress, serverOrigin, serverOptions);
suggest(address, origin, outputOptions);
async function refreshManagers() {
  if (searching.value) return;
  searching.value = true;
  try {
    const data = await fetchApi<ManagerDirectory>('/system/managers');
    if (Array.isArray(data.managers) && Array.isArray(data.local) && Array.isArray(data.clients))
      directory.value = data;
  } catch {
    directory.value = { available: false, local: [], managers: [], clients: [] };
  } finally {
    searching.value = false;
  }
}
onMounted(() => {
  void instances.fetchInstances();
  void refreshManagers();
});
onBeforeUnmount(() => {
  controller?.abort();
  lastSeat = '';
});

async function connect() {
  busy.value = true;
  error.value = '';
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    try {
      devices.value = (await navigator.mediaDevices.enumerateDevices()).filter(
        (d) => d.kind === 'audioinput',
      );
      if (!devices.value.some((d) => d.deviceId === mic.value)) {
        mic.value =
          devices.value.find((d) => /usb/i.test(d.label))?.deviceId ??
          devices.value[0]?.deviceId ??
          '';
      }
      if (!mic.value) throw Error('silent');
    } finally {
      stream.getTracks().forEach((track) => track.stop());
    }
  } catch (e) {
    error.value = explain(e);
  } finally {
    busy.value = false;
  }
}
async function checkInput() {
  if (busy.value || !mic.value) return;
  controller = new AbortController();
  const signal = controller.signal;
  busy.value = true;
  active.value = 'mic-test';
  phase.value = label('speak');
  peak.value = 0;
  error.value = '';
  message.value = '';
  try {
    await testMicrophone(mic.value, signal, (v) => (peak.value = v));
    message.value = label('inputOk') + ' · ' + peakLabel.value;
  } catch (e) {
    if (!signal.aborted) error.value = explain(e);
  } finally {
    busy.value = false;
    active.value = '';
    controller = undefined;
  }
}
const peakLabel = computed(
  () => label('peak') + ' · ' + (20 * Math.log10(peak.value || 0.000001)).toFixed(1) + ' dBFS',
);
async function readZones(signal?: AbortSignal) {
  const remote = zones.value.filter((z) => peerFor(z.id)).map((z) => peerFor(z.id)!.id);
  const peers = remote.length ? await request({ action: 'read', ids: remote }, signal) : [];
  const views = await Promise.all(
    zones.value.map((z) => {
      const output = peerFor(z.id);
      if (!output) {
        if (z.id.startsWith('peer:')) throw Error('linkLost');
        if (useServer.value)
          return Promise.all([dsp.fetchInstance(z.id), dsp.fetchLive(z.id)]).then(
            ([view, live]) => {
              if (!live.running || live.mute !== false) throw Error('inactiveDsp');
              return view;
            },
          );
        return dsp.fetchInstance(z.id);
      }
      const view = peers.find((v) => v.instanceId === output.id);
      if (!view) throw Error('linkLost');
      return { ...view, instanceId: z.id };
    }),
  );
  if (
    views.some(
      (v, i) =>
        !v.enabled ||
        (baseline.value.length &&
          JSON.stringify(v.settings) !== JSON.stringify(baseline.value[i]?.settings)),
    )
  )
    throw Error('changed');
  baseline.value = views;
  return views.map((v) => v.instanceId);
}
function explain(e: unknown) {
  const key = (e as Error).message;
  if (/Connection (error to Snapserver RPC: fetch failed|timeout to Snapserver RPC)/.test(key))
    return label('snapserverUnavailable');
  return te('calibration.' + key) ? label(key) : key;
}
async function run(id: string, automatic = false) {
  if (busy.value || !ready.value || (timed.value && !rolesValid.value)) return;
  controller = new AbortController();
  const signal = controller.signal;
  active.value = id;
  busy.value = true;
  peak.value = 0;
  phase.value = '';
  error.value = '';
  message.value = '';
  try {
    if (automatic) {
      phase.value = label('settling');
      await new Promise((resolve) => setTimeout(resolve, 1500));
      signal.throwIfAborted();
    }
    if (timed.value && zones.value.some((z) => peerFor(z.id) && !peerFor(z.id)?.supportsAlignment))
      throw Error('oldPeer');
    const ids = await readZones(signal);
    signal.throwIfAborted();
    const take = await measure(
      mic.value,
      ids,
      separate.value,
      signal,
      (solo) => {
        phase.value = solo ? zoneName(solo) : label('together');
      },
      (value) => (peak.value = value),
      playbackIds.value,
      timed.value,
      useServer.value ? play : undefined,
    );
    signal.throwIfAborted();
    await readZones(signal);
    signal.throwIfAborted();
    takes.value[id] = take;
    lastSeat = id;
  } catch (e) {
    if (!signal.aborted)
      error.value = [phase.value, explain(e), peak.value > 0 ? peakLabel.value : '']
        .filter(Boolean)
        .join(' · ');
  } finally {
    controller = undefined;
    active.value = '';
    busy.value = false;
    if (!verification.value && !Object.keys(takes.value).length) baseline.value = [];
  }
}
async function apply() {
  const timing = alignment.value?.changes;
  const point = points.value.find((p) => p.id === lastSeat);
  if (
    !point ||
    (!hasCuts.value && !timing) ||
    busy.value ||
    !window.confirm(
      label(timing ? 'confirmAlignment' : 'confirm') +
        '\n\n' +
        t('calibration.confirmVerify', { point: point.name }),
    )
  )
    return;
  busy.value = true;
  error.value = '';
  let remoteSaved = false;
  try {
    if (linkedSelection.value) await readZones();
    const changes: Change[] = baseline.value.map(({ instanceId: id, settings: before }, i) => {
      if (timing) {
        const change = timing.get(id);
        const alignment = change?.allpass
          ? { ...change, allpass: { ...change.allpass, id: crypto.randomUUID() } }
          : change;
        return { id, before, bands: [], alignment };
      }
      const bands = results.value[i]!.bands;
      if (before.eq.length + bands.length > 20) throw Error('changed');
      return { id, before, bands: bands.map((b) => ({ ...b, id: crypto.randomUUID() })) };
    });
    const seats = measuredSeats.value.map(({ seat }) => seat);
    const energy = zones.value.map((zone, i) =>
      zoneEnergy(room.value, zone, seats, changes[i]!.before.crossover),
    );
    const ranges: Record<string, boolean[]> = {
      '': roomEstimate(energy, !separate.value).map((v) => v !== null),
    };
    zones.value.forEach((zone, i) => {
      ranges[zone.id] = roomEstimate([energy[i]!]).map((v) => v !== null);
    });
    const snapshot: Verification = {
      before: takes.value,
      centers: [
        ...new Set(Array.from(alignment.value?.phaseErrors?.values() ?? [], (v) => v.center)),
      ],
      ranges,
    };
    const local = changes.filter((item) => !peerFor(item.id));
    const remote = changes.flatMap((item) => {
      const output = peerFor(item.id);
      return output ? [{ ...item, id: output.id }] : [];
    });
    const changed = (item: Change) => item.bands.length > 0 || !!item.alignment;
    if (remote.some(changed)) {
      message.value = label('reviewPeer');
      await request({ action: 'apply', zones: remote });
      remoteSaved = true;
    }
    if (local.some(changed)) {
      await fetchApi('/dsp/calibration/apply', {
        method: 'POST',
        body: JSON.stringify({ zones: local }),
      });
    }
    // Navigating away or losing a linked output invalidates the session.
    if (lastSeat !== point.id) return;
    reset();
    verification.value = snapshot;
  } catch (e) {
    message.value = '';
    if (remoteSaved) reset();
    error.value = (remoteSaved ? label('partial') + ' ' : '') + explain(e);
  } finally {
    busy.value = false;
  }
  if (verification.value) await run(point.id, true);
}
function line(values: number[]) {
  return values
    .map((v, i) => [40 + i * 6, 100 - Math.min(18, Math.max(-18, v)) * 5].join(','))
    .join(' ');
}
</script>
<template>
  <Layout>
    <div class="space-y-5 text-sm text-text-main">
      <PageHeader :title="t('clientDashboard.calibration')">
        <template #actions
          ><RouterLink class="text-brand-primary-text" to="/client"
            >← {{ t('clientDashboard.title') }}</RouterLink
          ></template
        >
      </PageHeader>
      <LocalHttps v-if="needsHttps" />
      <Card :title="label('serverTitle')">
        <template #action
          ><Button
            variant="secondary"
            size="sm"
            :disabled="busy"
            :loading="searching"
            @click="refreshManagers"
            >{{ label('refreshManagers') }}</Button
          ></template
        >
        <div class="space-y-3">
          <p role="status" class="text-xs text-text-muted">
            {{
              label(
                searching
                  ? 'searchingManagers'
                  : directory.managers.length
                    ? 'discoveredHelp'
                    : 'noManagers',
              )
            }}
          </p>
          <label class="flex items-center gap-2">
            <input type="checkbox" v-model="useServer" :disabled="busy || !!serverOrigin" />
            {{ label('otherServer') }}
          </label>
          <template v-if="useServer">
            <p class="text-text-muted">{{ label('serverHelp') }}</p>
            <ManagerChoices
              v-if="!serverOrigin"
              v-model="serverAddress"
              :items="serverOptions"
              :disabled="busy"
            />
            <div class="flex flex-wrap items-center gap-3">
              <template v-if="!serverOrigin">
                <input
                  type="url"
                  v-model.trim="serverAddress"
                  :disabled="busy"
                  :aria-label="label('serverAddress')"
                  placeholder="https://192.168.1.20:3443"
                  class="min-w-0 flex-1 rounded-lg border border-line bg-inset px-3 py-2"
                />
                <Button :disabled="busy || !serverAddress" @click="connectServer(serverAddress)">{{
                  label('pairServer')
                }}</Button>
              </template>
              <template v-else>
                <p role="status" class="break-all">
                  {{ serverOrigin }} · {{ label(authorized.length ? 'serverReady' : 'waiting') }}
                </p>
                <Button :disabled="busy" variant="secondary" @click="disconnectServer">{{
                  label('disconnect')
                }}</Button>
              </template>
            </div>
            <p v-if="authorized.length" class="text-text-muted">
              {{ authorized.map((o) => o.name).join(' · ') }}
            </p>
            <p v-if="missingApproval && authorized.length" class="text-danger">
              {{ label('unauthorizedZone') }}
            </p>
            <p v-if="serverProblem" role="alert" class="text-danger">{{ label(serverProblem) }}</p>
          </template>
          <p v-else class="text-text-muted">{{ label('localServer') }}</p>
        </div>
      </Card>
      <details class="rounded-xl border border-line bg-brand-surface p-4">
        <summary class="cursor-pointer font-semibold">
          {{ label(useServer ? 'extraOutputs' : 'link') }}
          {{ origin ? ' · ' + origin : outputOptions.length ? ' · ' + outputOptions.length : '' }}
        </summary>
        <p class="my-3 text-text-muted">{{ label(useServer ? 'extraHelp' : 'linkHelp') }}</p>
        <ManagerChoices v-if="!origin" v-model="address" :items="outputOptions" :disabled="busy" />
        <div class="flex flex-wrap items-center gap-3">
          <template v-if="!origin">
            <input
              v-model.trim="address"
              :disabled="busy"
              type="url"
              :aria-label="label('address')"
              placeholder="https://subs.example.com"
              class="min-w-0 flex-1 rounded-lg border border-line bg-inset px-3 py-2"
            />
            <Button :disabled="busy || !address" @click="link(address)">{{ label('pair') }}</Button>
          </template>
          <template v-else>
            <p role="status">{{ label(outputs.length ? 'linked' : 'waiting') }}</p>
            <Button :disabled="busy" variant="secondary" @click="disconnect">{{
              label('disconnect')
            }}</Button>
          </template>
        </div>
        <p v-if="problem" role="alert" class="mt-2 text-danger">{{ label(problem) }}</p>
      </details>
      <RoomEditor
        v-model="room"
        :instances="allOutputs"
        :busy="busy"
        :storage-error="storageError"
      />
      <Card :title="label('measure')">
        <div class="space-y-4">
          <label v-if="zones.length > 1" class="flex items-start gap-2">
            <input v-model="alignMode" :disabled="busy" type="checkbox" class="mt-1" />
            <strong>{{ label('alignMode') }}</strong>
          </label>
          <fieldset
            v-if="timed"
            :disabled="busy"
            class="space-y-3 rounded-xl border border-line p-4"
          >
            <p>{{ label('subHelp') }}</p>
            <div class="flex flex-wrap gap-3">
              <label v-for="z in zones" :key="z.id" class="flex items-center gap-2">
                <input type="checkbox" v-model="z.subwoofer" />{{ zoneName(z.id) }}
              </label>
            </div>
            <p v-if="!rolesValid" class="text-text-muted">{{ label('chooseSubs') }}</p>
            <label class="flex flex-wrap items-center gap-2"
              >{{ label('cross') }}
              <input
                v-model.number="crossover"
                :disabled="!!verification"
                type="number"
                min="45"
                max="225"
                placeholder="Auto"
                class="w-24 rounded-lg border border-line bg-inset px-2 py-1"
              />
            </label>
            <p class="text-text-muted">{{ label('timingHelp') }}</p>
          </fieldset>
          <label v-else-if="zones.length > 1" class="flex items-start gap-2">
            <input
              :checked="separate"
              :disabled="busy || linkedSelection"
              type="checkbox"
              class="mt-1"
              @change="individual = !individual"
            />
            <span
              ><strong>{{ label('individual') }}</strong>
              <span class="mt-1 block text-text-muted">{{
                separate ? label('sequence') : label('shared')
              }}</span>
            </span>
          </label>
          <p>{{ label('warning') }}</p>
          <p v-if="!supported" class="text-danger">{{ label('secure') }}</p>
          <template v-else>
            <div class="flex flex-wrap items-end gap-3">
              <Button :disabled="busy" variant="secondary" @click="connect">{{
                label('connect')
              }}</Button>
              <label
                v-if="devices.length"
                class="min-w-0 max-w-full text-xs font-medium text-text-muted"
                >{{ label('input') }}
                <select
                  v-model="mic"
                  :disabled="busy"
                  class="mt-1 block max-w-full rounded-lg border border-line bg-inset px-3 py-2.5 text-sm text-text-main"
                >
                  <option v-for="d in devices" :key="d.deviceId" :value="d.deviceId">
                    {{ d.label || d.deviceId }}
                  </option>
                </select>
              </label>
              <Button v-if="mic" :disabled="busy" variant="secondary" @click="checkInput">{{
                label('checkInput')
              }}</Button>
            </div>
            <p v-if="mic" class="text-text-muted">{{ label('testHelp') }}</p>
            <p v-if="verification" role="status" class="font-medium">{{ label('savedVerify') }}</p>
            <div class="flex flex-wrap gap-2">
              <Button
                v-for="m in points"
                :key="m.id"
                :disabled="busy || !mic || !ready || (timed && !rolesValid)"
                :loading="active === m.id"
                @click="run(m.id)"
              >
                {{
                  takes[m.id] ? '✓ ' + label('repeat') : label(verification ? 'verify' : 'start')
                }}
                · {{ m.name }}
              </Button>
              <Button v-if="active" variant="danger" @click="controller?.abort()">{{
                label('stop')
              }}</Button>
              <Button
                v-else-if="results.length || alignment || verification"
                variant="subtle"
                :disabled="busy"
                @click="reset"
                >{{ label('reset') }}</Button
              >
            </div>
            <p v-if="active" role="status">
              {{ phase }} · {{ label('peak') }} ·
              {{ (20 * Math.log10(peak || 0.000001)).toFixed(1) }} dBFS
              <meter min="0" max="1" :value="peak" />
            </p>
          </template>
          <p v-if="results.length || alignment || verification" class="text-text-muted">
            {{ label('clear') }}
          </p>
          <p v-if="error" role="alert" class="text-danger">{{ error }}</p>
          <p v-if="message" role="status" class="font-semibold text-success">{{ message }}</p>
        </div>
      </Card>
      <Comparison
        v-if="verification && measuredSeats.length"
        :verification="verification"
        :after="takes"
        :seats="points.filter((m) => takes[m.id])"
        :zones="separate && !timed ? zones.map((z) => ({ id: z.id, name: zoneName(z.id) })) : []"
      />
      <Card v-if="alignment" :title="label('alignment')">
        <p v-if="alignment.error" role="status">{{ label(alignment.error) }}</p>
        <div v-else class="space-y-4">
          <p class="font-semibold">{{ label('sumChange') }} +{{ alignment.gain.toFixed(1) }} dB</p>
          <div v-if="measuredSeats.length > 1" class="flex flex-wrap gap-2 text-xs tabular-nums">
            <span
              v-for="(db, i) in alignment.seatGains"
              :key="i"
              class="rounded-lg bg-inset px-3 py-2"
            >
              M{{ measuredSeats[i]!.index + 1 }} {{ measuredSeats[i]!.seat.name }} ·
              {{ db > 0 ? '+' : '' }}{{ db.toFixed(1) }} dB
            </span>
          </div>
          <div v-for="zone in zones" :key="zone.id" class="rounded-xl border border-line p-3">
            <strong>{{ zoneName(zone.id) }} · {{ label(zone.subwoofer ? 'sub' : 'main') }}</strong>
            <p v-if="alignment.phaseErrors.has(zone.id)" class="my-2 text-sm tabular-nums">
              {{ label('crossBand') }} · {{ alignment.phaseErrors.get(zone.id)!.center }} Hz
              <span class="mt-1 block text-text-muted"
                >{{ label('phaseError') }}
                <b class="text-text-main"
                  >{{ alignment.phaseErrors.get(zone.id)!.measured }}° →
                  {{ alignment.phaseErrors.get(zone.id)!.predicted }}°</b
                >
              </span>
            </p>
            <AlignmentSummary :change="alignment.changes.get(zone.id)" />
          </div>
          <p class="text-text-muted">{{ label('alignmentHelp') }}</p>
          <Button :disabled="busy" @click="apply">{{ label('saveAlignment') }}</Button>
        </div>
      </Card>
      <Card v-if="results.length" :title="label('proposal')">
        <label class="mb-2 flex items-center gap-2 font-semibold">
          <input v-model="reflections" type="checkbox" :disabled="busy" />{{ label('reflections') }}
        </label>
        <p class="mb-3 text-text-muted">{{ label('estimate') }}</p>
        <p>{{ label('chart') }} {{ combinedCurve ? label('sum') : '' }}</p>
        <div class="my-4 grid gap-4" :class="results.length > 1 ? 'xl:grid-cols-2' : ''">
          <article
            v-for="result in results"
            :key="result.id"
            class="rounded-xl border border-line p-4"
          >
            <h4 class="font-bold">{{ result.name }}</h4>
            <p class="text-text-muted">{{ result.equipment }}</p>
            <p class="mt-1 text-xs font-semibold">
              {{ result.range ? label('range') + ' · ' + result.range : label('noRange') }}
            </p>
            <svg class="mx-auto w-full max-w-3xl" viewBox="0 0 550 220">
              <g v-for="v in [-15, 0, 15]" :key="v" fill="currentColor">
                <text x="4" :y="105 - v * 5">{{ v }}</text>
                <line
                  x1="40"
                  x2="520"
                  :y1="100 - v * 5"
                  :y2="100 - v * 5"
                  stroke="currentColor"
                  opacity=".2"
                />
              </g>
              <text
                v-for="(f, i) in [32, 64, 128, 256]"
                :key="f"
                :x="40 + i * 144"
                y="212"
                fill="currentColor"
              >
                {{ f }} Hz
              </text>
              <polyline
                v-if="combinedCurve"
                :points="line(combinedCurve)"
                fill="none"
                stroke="currentColor"
                stroke-dasharray="5 4"
                opacity=".7"
              />
              <polyline
                v-for="(values, i) in [result.measured, result.predicted]"
                :key="i"
                :points="line(values)"
                fill="none"
                stroke-width="2.5"
                :stroke="i ? '#0d9980' : '#9661ef'"
              />
            </svg>
            <div v-if="result.bands.length" class="flex flex-wrap gap-2">
              <span v-for="b in result.bands" :key="b.id" class="rounded-lg bg-inset p-2"
                >{{ b.freq }} Hz · {{ b.gain }} dB · Q {{ b.q }}</span
              >
            </div>
            <p v-else>{{ label('flat') }}</p>
          </article>
        </div>
        <Button v-if="hasCuts" :disabled="busy" class="self-start" @click="apply">{{
          label('apply')
        }}</Button>
      </Card>
    </div>
  </Layout>
</template>
