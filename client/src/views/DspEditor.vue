<script setup lang="ts">
// Per-instance DSP editor: turn DSP on, shape the sound (EQ, channels,
// crossover, preamp, limiter), watch live levels and volume, manage presets
// and import REW / Equalizer APO filters. While DSP is on, every sound change
// is heard at once; Save keeps it, and Revert or leaving the page brings the
// saved sound back. Turning DSP on or off, the sample rate, the buffer and the
// latency offset wait for Save, because they restart audio.

import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import { useI18n } from 'vue-i18n';
import Layout from '../components/Layout.vue';
import Card from '../components/Card.vue';
import PageHeader from '../components/ui/PageHeader.vue';
import Badge from '../components/ui/Badge.vue';
import Button from '../components/ui/Button.vue';
import Toggle from '../components/ui/Toggle.vue';
import Select from '../components/ui/Select.vue';
import Modal from '../components/ui/Modal.vue';
import Input from '../components/ui/Input.vue';
import EmptyState from '../components/ui/EmptyState.vue';
import Skeleton from '../components/ui/Skeleton.vue';
import ResponseCurve from '../components/dsp/ResponseCurve.vue';
import LevelMeter from '../components/dsp/LevelMeter.vue';
import NumField from '../components/dsp/NumField.vue';
import { createLivePreview } from '../components/dsp/livePreview';
import { bandHasGain } from '../components/dsp/curveMath';
import { previewResponse } from '../components/dsp/responseMath';
import { openLevelStream, useDspStore } from '../stores/dsp';
import { useUIStore } from '../stores/ui';
import type {
  ChannelMode,
  CrossoverOrder,
  DspChunksize,
  DspInstanceView,
  DspLevels,
  DspLiveState,
  DspSamplerate,
  DspSettings,
  EqBand,
  EqBandType,
  ResponseResult,
} from '@shared/dsp';

const MAX_BANDS = 20;

const { t } = useI18n({ useScope: 'global' });
const route = useRoute();
const dsp = useDspStore();
const ui = useUIStore();

const id = computed(() => String(route.params.id));

const loading = ref(true);
const loadError = ref('');
const view = ref<DspInstanceView | null>(null);
const enabled = ref(false);
const settings = ref<DspSettings | null>(null);
const snapshot = ref('');
const saving = ref(false);

const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v));
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const current = () => JSON.stringify({ enabled: enabled.value, settings: settings.value });
const dirty = computed(() => settings.value !== null && current() !== snapshot.value);

function adopt(v: DspInstanceView) {
  view.value = v;
  enabled.value = v.enabled;
  settings.value = clone(v.settings);
  snapshot.value = current();
}

async function load() {
  loading.value = true;
  loadError.value = '';
  try {
    const [v] = await Promise.all([dsp.fetchInstance(id.value), dsp.fetchStatus(), dsp.fetchPresets().catch(() => [])]);
    adopt(v);
  } catch (err) {
    loadError.value = errText(err);
  } finally {
    loading.value = false;
  }
}

async function save() {
  if (!settings.value) return;
  saving.value = true;
  try {
    // A draft arriving after the save would replace what was just saved.
    await preview.settle();
    adopt(await dsp.saveInstance(id.value, { enabled: enabled.value, settings: settings.value }));
    preview.setPlaying(savedSound());
    liveError.value = '';
    ui.showToast(t('dsp.saved'), 'success');
    void dsp.fetchStatus();
  } catch (err) {
    ui.showToast(t('dsp.saveFailed') + errText(err), 'error', 8000);
    preview.setPlaying(null);
  } finally {
    saving.value = false;
    playDraft();
  }
}

function revert() {
  if (view.value) adopt(view.value);
}

// ── live changes ───────────────────────────────────────────────────────
const liveError = ref('');
const preview = createLivePreview(
  // The instance shown, not the route's: this still runs while leaving.
  s => dsp.previewInstance(view.value!.instanceId, s),
  err => (liveError.value = err ? errText(err) : ''),
);

type HardwareSettings = Pick<DspSettings, 'samplerate' | 'chunksize' | 'latencyOffsetMs'>;
const hardwareOf = ({ samplerate, chunksize, latencyOffsetMs }: DspSettings): HardwareSettings => ({
  samplerate,
  chunksize,
  latencyOffsetMs,
});

const savedSound = (): DspSettings => ({ ...soundOnly(view.value!.settings), ...hardwareOf(view.value!.settings) });
const draftSound = (): DspSettings => ({ ...soundOnly(settings.value!), ...hardwareOf(view.value!.settings) });

const liveOn = computed(() => !!view.value?.enabled && enabled.value);
const waitsForSave = computed(
  () =>
    !!view.value &&
    !!settings.value &&
    JSON.stringify(hardwareOf(settings.value)) !== JSON.stringify(hardwareOf(view.value.settings)),
);

function playDraft() {
  if (liveOn.value && settings.value && !saving.value) preview.push(draftSound());
}

watch([settings, enabled], playDraft, { deep: true });

const unsavedText = computed(() => {
  if (!liveOn.value) return t('dsp.unsavedChanges');
  if (liveError.value) return t('dsp.liveFailed', { error: liveError.value });
  return waitsForSave.value ? t('dsp.waitsForSave') : t('dsp.liveUnsaved');
});

/** Closing the tab: no time to queue, so the saved sound goes straight out. */
function onPageHide() {
  if (!view.value?.enabled || preview.isPlaying(savedSound())) return;
  void dsp.previewInstance(view.value.instanceId, savedSound(), { keepalive: true }).catch(() => {});
  preview.setPlaying(null);
}

/** Back from the browser's page cache, with the draft still on screen. */
function onPageShow(ev: PageTransitionEvent) {
  if (ev.persisted) playDraft();
}

const notInstalled = computed(() => dsp.status !== null && !dsp.status.installed && !view.value?.enabled);
const nyquist = computed(() => (settings.value?.samplerate ?? 48000) / 2);

// ── response preview ───────────────────────────────────────────────────
// Computed here (same math as the server) so the curve follows a dragged
// point on every frame. The server still computes the preamp it writes.
const response = computed<ResponseResult | null>(() => (settings.value ? previewResponse(settings.value) : null));

const autoPreamp = computed(() => response.value?.autoPreampDb ?? view.value?.autoPreampDb ?? 0);

// ── EQ bands ───────────────────────────────────────────────────────────
const selectedBand = ref<string | null>(null);

const bandTypeOptions = computed(() =>
  (['peaking', 'lowshelf', 'highshelf', 'lowpass', 'highpass', 'notch', 'allpass'] as EqBandType[]).map(v => ({
    value: v,
    label: t(`dsp.type${v.charAt(0).toUpperCase()}${v.slice(1)}`),
  })),
);

const newId = () => `b${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;

function addBand() {
  const s = settings.value;
  if (!s || s.eq.length >= MAX_BANDS) return;
  const used = new Set(s.eq.map(b => b.freq));
  const freq = [1000, 100, 250, 500, 2000, 4000, 8000, 60, 160, 12000].find(f => !used.has(f) && f < nyquist.value) ?? 1000;
  const band: EqBand = { id: newId(), enabled: true, type: 'peaking', freq, gain: 0, q: 1 };
  s.eq.push(band);
  selectedBand.value = band.id;
}

function removeBand(bandId: string) {
  if (!settings.value) return;
  settings.value.eq = settings.value.eq.filter(b => b.id !== bandId);
  if (selectedBand.value === bandId) selectedBand.value = null;
}

function updateBand(bandId: string, patch: Partial<EqBand>) {
  const band = settings.value?.eq.find(b => b.id === bandId);
  if (band) Object.assign(band, patch);
}

// ── crossover templates ────────────────────────────────────────────────
function applyTemplate(kind: 'full' | 'sub' | 'sat') {
  const x = settings.value?.crossover;
  if (!x) return;
  x.highpass.enabled = kind === 'sat';
  x.lowpass.enabled = kind === 'sub';
  if (kind === 'sat') Object.assign(x.highpass, { freq: 80, order: 4 });
  if (kind === 'sub') Object.assign(x.lowpass, { freq: 80, order: 4 });
}

const orderOptions = computed(() => ([2, 4, 8] as CrossoverOrder[]).map(o => ({ value: o, label: t(`dsp.order${o}`) })));
const modeOptions = computed(() =>
  (['stereo', 'mono', 'left', 'right', 'swap'] as ChannelMode[]).map(m => ({
    value: m,
    label: t(`dsp.mode${m.charAt(0).toUpperCase()}${m.slice(1)}`),
  })),
);
const samplerateOptions = ([44100, 48000, 96000] as DspSamplerate[]).map(r => ({ value: r, label: `${r / 1000} kHz` }));
const chunkOptions = computed(() => [
  { value: 512, label: t('dsp.profileLow') },
  { value: 1024, label: t('dsp.profileBalanced') },
  { value: 2048, label: t('dsp.profileSafe') },
]);

/**
 * Where this draft's latency comes from. `compensated` mirrors
 * server/src/dsp/config.ts's dspLatencyMs(): the value passed to snapclient
 * as --latency, so it plays that much earlier and the output stays in sync.
 * Channel delays come on top and are not compensated.
 */
const latency = computed(() => {
  const s = settings.value;
  if (!s) return { bufferMs: 0, offsetMs: 0, compensated: 0, delays: [0, 0] };
  const bufferMs = Math.ceil((1000 * 2 * s.chunksize) / s.samplerate);
  return {
    bufferMs,
    offsetMs: s.latencyOffsetMs,
    compensated: Math.max(0, bufferMs + s.latencyOffsetMs),
    delays: s.channels.map(c => c.delayMs),
  };
});
const hasChannelDelay = computed(() => latency.value.delays.some(d => d > 0));
const signedMs = (v: number) => (v > 0 ? `+${v}` : `${v}`);

// ── live strip ─────────────────────────────────────────────────────────
const live = ref<DspLiveState | null>(null);
const levels = ref<DspLevels | null>(null);
const volume = ref(0);
let volumeTouched = 0;
let volumeTimer: ReturnType<typeof setTimeout> | null = null;
let closeStream: (() => void) | null = null;

function stopLive() {
  closeStream?.();
  closeStream = null;
  levels.value = null;
}

async function startLive() {
  stopLive();
  if (!view.value?.enabled) {
    live.value = null;
    return;
  }
  try {
    applyLive(await dsp.fetchLive(id.value));
  } catch {
    live.value = null;
  }
  closeStream = openLevelStream(id.value, {
    onLevels: l => (levels.value = l),
    onState: applyLive,
  });
}

function applyLive(s: DspLiveState) {
  const started = s.running && !live.value?.running;
  live.value = s;
  if (started) {
    // A DSP that (re)started plays its saved config, not the draft.
    preview.setPlaying(null);
    playDraft();
  }
  if (s.volumeDb !== null && Date.now() - volumeTouched > 1500) volume.value = s.volumeDb;
}

function onVolume(ev: Event) {
  volume.value = Number((ev.target as HTMLInputElement).value);
  volumeTouched = Date.now();
  if (volumeTimer) clearTimeout(volumeTimer);
  volumeTimer = setTimeout(() => {
    dsp.setVolume(id.value, volume.value).catch(err => ui.showToast(errText(err), 'error'));
  }, 120);
}

async function toggleMute() {
  const next = !live.value?.mute;
  try {
    await dsp.setMute(id.value, next);
    if (live.value) live.value.mute = next;
  } catch (err) {
    ui.showToast(errText(err), 'error');
  }
}

watch(() => view.value?.enabled, () => void startLive());

// ── unit control and logs ──────────────────────────────────────────────
const logs = ref<string | null>(null);
const restarting = ref(false);

async function restart() {
  restarting.value = true;
  try {
    await dsp.control(id.value, 'restart');
    ui.showToast(t('dsp.restarted'), 'success');
    view.value = await dsp.fetchInstance(id.value);
    live.value = null;
    void startLive();
  } catch (err) {
    ui.showToast(errText(err), 'error');
  } finally {
    restarting.value = false;
  }
}

async function toggleLogs() {
  if (logs.value !== null) {
    logs.value = null;
    return;
  }
  try {
    logs.value = await dsp.fetchLogs(id.value);
  } catch (err) {
    ui.showToast(errText(err), 'error');
  }
}

const unitVariant = computed(() => {
  const s = view.value?.unitStatus;
  if (s === 'active') return 'success';
  if (s === 'failed') return 'danger';
  if (s === 'activating' || s === 'reloading') return 'warning';
  return 'neutral';
});

// ── presets ────────────────────────────────────────────────────────────
const presetId = ref<string | null>(null);
const showSavePreset = ref(false);
const presetName = ref('');
const showDeletePreset = ref(false);

const presetOptions = computed(() => dsp.presets.map(p => ({ value: p.id, label: p.name })));
const chosenPreset = computed(() => dsp.presets.find(p => p.id === presetId.value) ?? null);

function loadPreset() {
  const p = chosenPreset.value;
  if (!p || !settings.value) return;
  const { samplerate, chunksize, latencyOffsetMs } = settings.value;
  settings.value = { ...clone(p.settings), samplerate, chunksize, latencyOffsetMs };
  ui.showToast(t('dsp.presetLoaded', { name: p.name }), 'info');
}

function soundOnly(s: DspSettings) {
  const { samplerate: _sr, chunksize: _cs, latencyOffsetMs: _lo, ...sound } = clone(s);
  return sound;
}

async function savePreset() {
  if (!settings.value || !presetName.value.trim()) return;
  const name = presetName.value.trim();
  try {
    const existing = dsp.presets.find(p => p.name.toLowerCase() === name.toLowerCase());
    const preset = existing
      ? await dsp.updatePreset(existing.id, name, soundOnly(settings.value))
      : await dsp.createPreset(name, soundOnly(settings.value));
    presetId.value = preset.id;
    showSavePreset.value = false;
    ui.showToast(t('dsp.presetSaved', { name }), 'success');
  } catch (err) {
    ui.showToast(t('dsp.presetFailed') + errText(err), 'error');
  }
}

async function deletePreset() {
  if (!presetId.value) return;
  try {
    await dsp.deletePreset(presetId.value);
    presetId.value = null;
    showDeletePreset.value = false;
    ui.showToast(t('dsp.presetDeleted'), 'success');
  } catch (err) {
    ui.showToast(t('dsp.presetFailed') + errText(err), 'error');
  }
}

// ── REW / APO import ───────────────────────────────────────────────────
const showImport = ref(false);
const importText = ref('');
const importing = ref(false);

async function pickFile(ev: Event) {
  const file = (ev.target as HTMLInputElement).files?.[0];
  if (file) importText.value = await file.text();
}

async function runImport() {
  if (!settings.value || !importText.value.trim()) return;
  importing.value = true;
  try {
    const r = await dsp.importRew(importText.value);
    settings.value.eq = r.bands;
    if (r.preampDb !== undefined) {
      settings.value.preampMode = 'manual';
      settings.value.preampDb = Math.max(-40, Math.min(12, r.preampDb));
    }
    showImport.value = false;
    importText.value = '';
    ui.showToast(t('dsp.imported', { count: r.bands.length }), 'success');
    if (r.warnings.length) ui.showToast(t('dsp.importWarnings', { list: r.warnings.slice(0, 3).join('; ') }), 'warning', 10000);
  } catch (err) {
    ui.showToast(t('dsp.importFailed') + errText(err), 'error');
  } finally {
    importing.value = false;
  }
}

function setSamplerate(v: string | number) {
  if (settings.value) settings.value.samplerate = Number(v) as DspSamplerate;
}
function setChunksize(v: string | number) {
  if (settings.value) settings.value.chunksize = Number(v) as DspChunksize;
}

function beforeUnload(ev: BeforeUnloadEvent) {
  if (dirty.value) ev.preventDefault();
}

onMounted(async () => {
  window.addEventListener('beforeunload', beforeUnload);
  window.addEventListener('pagehide', onPageHide);
  window.addEventListener('pageshow', onPageShow);
  await load();
});

onBeforeUnmount(() => {
  window.removeEventListener('beforeunload', beforeUnload);
  window.removeEventListener('pagehide', onPageHide);
  window.removeEventListener('pageshow', onPageShow);
  if (view.value?.enabled) preview.push(savedSound());
  stopLive();
  if (volumeTimer) clearTimeout(volumeTimer);
});

const fmtDb = (v: number) => {
  const r = Math.round(v * 10) / 10;
  return r > 0 ? `+${r}` : `${r}`;
};
</script>

<template>
  <Layout>
    <div class="space-y-6 pb-24">
      <RouterLink to="/client" class="inline-flex items-center gap-1 text-sm text-text-muted hover:text-text-main">
        <span class="material-symbols-outlined text-[1rem]" aria-hidden="true">arrow_back</span>
        {{ t('dsp.back') }}
      </RouterLink>

      <PageHeader :title="t('dsp.title', { name: view?.instanceName ?? '…' })" :description="t('dsp.subtitle')">
        <template #badge>
          <Badge v-if="view" :variant="view.enabled ? 'success' : 'neutral'">{{ view.enabled ? t('dsp.badgeOn') : t('dsp.badgeOff') }}</Badge>
        </template>
      </PageHeader>

      <div v-if="loading" class="space-y-4">
        <Skeleton variant="rect" height="8rem" />
        <Skeleton variant="rect" height="16rem" />
      </div>

      <p v-else-if="loadError" class="rounded-xl border border-danger/30 bg-danger/10 p-4 text-sm text-danger" role="alert">
        {{ t('dsp.loadFailed') }}{{ loadError }}
      </p>

      <EmptyState v-else-if="notInstalled" icon="graphic_eq" :title="t('dsp.notInstalledTitle')" :description="t('dsp.notInstalledDescription')">
        <template #action>
          <RouterLink to="/client"><Button>{{ t('dsp.goToClient') }}</Button></RouterLink>
        </template>
      </EmptyState>

      <template v-else-if="settings && view">
        <!-- status + live -->
        <div class="grid gap-6 lg:grid-cols-2">
          <Card :title="t('dsp.statusSection')">
            <div class="space-y-4">
              <div>
                <Toggle v-model="enabled" :label="t('dsp.enable')" data-testid="dsp-enable" />
                <p class="mt-1 text-xs text-text-muted">{{ t('dsp.enableHint') }}</p>
              </div>
              <dl class="grid grid-cols-2 gap-3 text-sm">
                <div>
                  <dt class="text-[10px] font-semibold text-text-muted uppercase tracking-wider">{{ t('dsp.unitStatus') }}</dt>
                  <dd class="mt-1"><Badge :variant="unitVariant" size="sm">{{ view.unitStatus }}</Badge></dd>
                </div>
                <div>
                  <dt class="text-[10px] font-semibold text-text-muted uppercase tracking-wider">{{ t('dsp.latency') }}</dt>
                  <dd class="mt-1 font-mono tabular-nums" data-testid="dsp-latency">{{ t('dsp.latencyValue', { ms: enabled ? latency.compensated : 0 }) }}</dd>
                </div>
              </dl>
              <div class="rounded-lg bg-inset p-3 text-xs" data-testid="dsp-latency-breakdown">
                <dl class="space-y-1">
                  <div class="flex justify-between gap-3">
                    <dt class="text-text-muted">{{ t('dsp.latencyBuffer') }}</dt>
                    <dd class="font-mono tabular-nums">{{ t('dsp.latencyValue', { ms: latency.bufferMs }) }}</dd>
                  </div>
                  <div class="flex justify-between gap-3">
                    <dt class="text-text-muted">{{ t('dsp.latencyOffsetShort') }}</dt>
                    <dd class="font-mono tabular-nums">{{ t('dsp.latencyValue', { ms: signedMs(latency.offsetMs) }) }}</dd>
                  </div>
                  <div class="flex justify-between gap-3 border-t border-line pt-1 font-semibold">
                    <dt>{{ t('dsp.latencyCompensated') }}</dt>
                    <dd class="font-mono tabular-nums">{{ t('dsp.latencyValue', { ms: latency.compensated }) }}</dd>
                  </div>
                  <div v-if="hasChannelDelay" class="flex justify-between gap-3 text-warning">
                    <dt>{{ t('dsp.latencyChannelDelay') }}</dt>
                    <dd class="font-mono tabular-nums">{{ t('dsp.left') }} {{ latency.delays[0] ?? 0 }} · {{ t('dsp.right') }} {{ latency.delays[1] ?? 0 }} ms</dd>
                  </div>
                </dl>
                <p class="mt-2 text-text-muted">{{ enabled ? t('dsp.latencyExplain', { ms: latency.compensated }) : t('dsp.latencyOffExplain') }}</p>
              </div>
              <div v-if="view.enabled" class="flex flex-wrap gap-2">
                <Button variant="subtle" size="sm" :loading="restarting" @click="restart">{{ t('dsp.restartDsp') }}</Button>
                <Button variant="ghost" size="sm" @click="toggleLogs">{{ logs === null ? t('dsp.showLogs') : t('dsp.hideLogs') }}</Button>
              </div>
              <pre v-if="logs !== null" class="max-h-56 overflow-auto rounded-lg bg-inset p-3 text-[11px] leading-relaxed text-text-main whitespace-pre-wrap">{{ logs || t('dsp.noLogs') }}</pre>
            </div>
          </Card>

          <Card :title="t('dsp.liveSection')">
            <p v-if="!view.enabled" class="text-sm text-text-muted">{{ t('dsp.liveOffHint') }}</p>
            <div v-else class="space-y-4" data-testid="dsp-live">
              <div class="space-y-1.5">
                <div class="flex items-center justify-between">
                  <label for="dsp-volume" class="text-[10px] font-semibold text-text-muted uppercase tracking-wider">{{ t('dsp.volume') }}</label>
                  <span class="font-mono text-xs tabular-nums">{{ t('dsp.volumeValue', { db: volume.toFixed(1) }) }}</span>
                </div>
                <div class="flex items-center gap-3">
                  <input
                    id="dsp-volume"
                    type="range"
                    min="-60"
                    max="0"
                    step="0.5"
                    :value="volume"
                    class="min-w-0 flex-1 accent-brand-primary"
                    :disabled="!live?.running"
                    @input="onVolume"
                  />
                  <Button variant="subtle" size="sm" :disabled="!live?.running" :aria-pressed="!!live?.mute" @click="toggleMute">
                    <span class="material-symbols-outlined text-[1rem]" aria-hidden="true">{{ live?.mute ? 'volume_off' : 'volume_up' }}</span>
                    {{ live?.mute ? t('dsp.unmute') : t('dsp.mute') }}
                  </Button>
                </div>
              </div>
              <div class="grid gap-4 sm:grid-cols-2">
                <LevelMeter :label="t('dsp.input')" :peak="levels?.capturePeak ?? []" :rms="levels?.captureRms ?? []" :channel-labels="[t('dsp.left'), t('dsp.right')]" />
                <LevelMeter :label="t('dsp.output')" :peak="levels?.playbackPeak ?? []" :rms="levels?.playbackRms ?? []" :channel-labels="[t('dsp.left'), t('dsp.right')]" />
              </div>
              <dl class="grid grid-cols-3 gap-3 text-xs">
                <div>
                  <dt class="text-text-muted">{{ t('dsp.state') }}</dt>
                  <dd class="font-medium">{{ live?.running ? live.state : t('dsp.notRunning') }}</dd>
                </div>
                <div>
                  <dt class="text-text-muted">{{ t('dsp.load') }}</dt>
                  <dd class="font-mono tabular-nums">{{ live?.processingLoad != null ? `${live.processingLoad.toFixed(1)} %` : '—' }}</dd>
                </div>
                <div>
                  <dt class="text-text-muted">{{ t('dsp.clipped') }}</dt>
                  <dd class="font-mono tabular-nums" :class="{ 'text-danger': (live?.clippedSamples ?? 0) > 0 }">{{ live?.clippedSamples ?? '—' }}</dd>
                </div>
              </dl>
            </div>
          </Card>
        </div>

        <!-- curve -->
        <Card :title="t('dsp.responseSection')">
          <template #action>
            <span v-if="response" class="font-mono text-xs tabular-nums text-text-muted">{{ t('dsp.peak', { db: fmtDb(response.peakDb) }) }}</span>
          </template>
          <ResponseCurve
            :points="response?.points ?? []"
            :bands="settings.eq"
            :selected-id="selectedBand"
            :nyquist="nyquist"
            :aria-label="t('dsp.responseSection')"
            @select="selectedBand = $event"
            @update-band="updateBand"
          />
          <p class="mt-2 text-xs text-text-muted">{{ t('dsp.responseHint') }}</p>
        </Card>

        <!-- EQ table -->
        <Card :title="t('dsp.eqSection')">
          <div class="mb-3 flex flex-wrap justify-end gap-2">
            <Button variant="subtle" size="sm" @click="showImport = true">{{ t('dsp.importRew') }}</Button>
            <Button size="sm" :disabled="settings.eq.length >= MAX_BANDS" data-testid="add-band" @click="addBand">{{ t('dsp.addBand') }}</Button>
          </div>
          <p v-if="settings.eq.length === 0" class="text-sm text-text-muted">{{ t('dsp.eqEmpty') }}</p>
          <div v-else class="space-y-2">
            <div
              v-for="(band, i) in settings.eq"
              :key="band.id"
              class="grid grid-cols-[auto_1fr_auto] items-end gap-2 rounded-xl border p-2 sm:grid-cols-[5.5rem_minmax(8rem,1.4fr)_1fr_1fr_1fr_2.5rem]"
              :class="band.id === selectedBand ? 'border-brand-primary/50 bg-brand-primary/5' : 'border-line'"
              data-testid="eq-row"
              @focusin="selectedBand = band.id"
            >
              <div class="flex items-center gap-2 self-center">
                <span class="w-4 text-center text-xs font-bold text-text-muted">{{ i + 1 }}</span>
                <Toggle v-model="band.enabled" :label="`${t('dsp.bandEnabled')} ${i + 1}`" class="[&>span:last-child]:sr-only" />
              </div>
              <Select v-model="band.type" :options="bandTypeOptions" />
              <button
                type="button"
                class="self-center justify-self-end rounded-lg p-1.5 text-text-muted hover:bg-danger/10 hover:text-danger sm:order-last"
                :aria-label="t('dsp.removeBand', { n: i + 1 })"
                @click="removeBand(band.id)"
              >
                <span class="material-symbols-outlined text-[1.1rem]" aria-hidden="true">delete</span>
              </button>
              <div class="col-span-3 grid grid-cols-3 gap-2 sm:contents">
                <NumField v-model="band.freq" :label="t('dsp.bandFreq')" :min="10" :max="Math.min(20000, nyquist - 1)" :step="1" />
                <NumField v-model="band.gain" :label="t('dsp.bandGain')" :min="-24" :max="24" :step="0.1" :disabled="!bandHasGain(band.type)" />
                <NumField v-model="band.q" :label="t('dsp.bandQ')" :min="0.1" :max="20" :step="0.01" />
              </div>
            </div>
            <div class="flex justify-between pt-1 text-xs text-text-muted">
              <span>{{ t('dsp.maxBands', { max: MAX_BANDS }) }}</span>
              <button type="button" class="hover:text-danger" @click="settings.eq = []">{{ t('dsp.clearBands') }}</button>
            </div>
          </div>
        </Card>

        <div class="grid gap-6 lg:grid-cols-2">
          <!-- channels -->
          <Card :title="t('dsp.channelsSection')">
            <div class="space-y-4">
              <div>
                <p class="text-[10px] font-semibold text-text-muted uppercase tracking-wider mb-1">{{ t('dsp.channelMode') }}</p>
                <Select v-model="settings.channelMode" :options="modeOptions" />
              </div>
              <div v-for="(ch, i) in settings.channels" :key="i" class="rounded-xl border border-line p-3 space-y-3">
                <p class="text-sm font-medium">{{ i === 0 ? t('dsp.channelLeft') : t('dsp.channelRight') }}</p>
                <div class="grid grid-cols-2 gap-3">
                  <NumField v-model="ch.trimDb" :label="t('dsp.trim')" :min="-40" :max="12" :step="0.1" />
                  <NumField v-model="ch.delayMs" :label="t('dsp.delay')" :min="0" :max="500" :step="0.01" />
                </div>
                <div class="flex flex-wrap gap-x-6 gap-y-2 text-sm">
                  <Toggle v-model="ch.invert" :label="t('dsp.invert')" />
                  <Toggle v-model="ch.mute" :label="t('dsp.channelMute')" />
                </div>
              </div>
            </div>
          </Card>

          <!-- crossover -->
          <Card :title="t('dsp.crossoverSection')">
            <div class="space-y-4">
              <p class="text-xs text-text-muted">{{ t('dsp.crossoverHint') }}</p>
              <div class="flex flex-wrap gap-2">
                <Button variant="subtle" size="sm" @click="applyTemplate('full')">{{ t('dsp.templateFull') }}</Button>
                <Button variant="subtle" size="sm" data-testid="template-sub" @click="applyTemplate('sub')">{{ t('dsp.templateSub') }}</Button>
                <Button variant="subtle" size="sm" @click="applyTemplate('sat')">{{ t('dsp.templateSat') }}</Button>
              </div>
              <div v-for="side in (['highpass', 'lowpass'] as const)" :key="side" class="rounded-xl border border-line p-3 space-y-3">
                <Toggle v-model="settings.crossover[side].enabled" :label="side === 'highpass' ? t('dsp.highpass') : t('dsp.lowpass')" />
                <div class="grid grid-cols-2 gap-3">
                  <NumField
                    v-model="settings.crossover[side].freq"
                    :label="t('dsp.crossoverFreq')"
                    :min="10"
                    :max="Math.min(20000, nyquist - 1)"
                    :step="1"
                    :disabled="!settings.crossover[side].enabled"
                  />
                  <div>
                    <p class="text-[10px] font-semibold text-text-muted uppercase tracking-wider mb-1">{{ t('dsp.crossoverOrder') }}</p>
                    <Select
                      :model-value="settings.crossover[side].order"
                      :options="orderOptions"
                      :disabled="!settings.crossover[side].enabled"
                      @update:model-value="settings.crossover[side].order = Number($event) as CrossoverOrder"
                    />
                  </div>
                </div>
              </div>
            </div>
          </Card>

          <!-- preamp + limiter -->
          <Card :title="t('dsp.gainSection')">
            <div class="space-y-4">
              <div>
                <Toggle
                  :model-value="settings.preampMode === 'auto'"
                  :label="t('dsp.preampAuto')"
                  @update:model-value="settings.preampMode = $event ? 'auto' : 'manual'"
                />
                <p class="mt-1 text-xs text-text-muted">{{ t('dsp.preampAutoHint', { db: fmtDb(autoPreamp) }) }}</p>
              </div>
              <NumField v-if="settings.preampMode === 'manual'" v-model="settings.preampDb" :label="t('dsp.preampValue')" :min="-40" :max="12" :step="0.1" />
              <div class="rounded-xl border border-line p-3 space-y-3">
                <Toggle v-model="settings.limiter.enabled" :label="t('dsp.limiter')" />
                <div class="grid grid-cols-2 gap-3 items-end">
                  <NumField v-model="settings.limiter.clipLimitDb" :label="t('dsp.clipLimit')" :min="-20" :max="0" :step="0.1" :disabled="!settings.limiter.enabled" />
                  <div class="pb-2">
                    <Toggle v-model="settings.limiter.softClip" :label="t('dsp.softClip')" :disabled="!settings.limiter.enabled" />
                  </div>
                </div>
              </div>
            </div>
          </Card>

          <!-- presets -->
          <Card :title="t('dsp.presetsSection')">
            <div class="space-y-3">
              <p class="text-xs text-text-muted">{{ t('dsp.presetsHint') }}</p>
              <p v-if="dsp.presets.length === 0" class="text-sm text-text-muted">{{ t('dsp.noPresets') }}</p>
              <Select v-else v-model="presetId" :options="presetOptions" :placeholder="t('dsp.presetPick')" />
              <div class="flex flex-wrap gap-2">
                <Button variant="subtle" size="sm" :disabled="!chosenPreset" @click="loadPreset">{{ t('dsp.presetLoad') }}</Button>
                <Button
                  variant="subtle"
                  size="sm"
                  @click="
                    presetName = chosenPreset?.name ?? '';
                    showSavePreset = true;
                  "
                >
                  {{ t('dsp.presetSaveAs') }}
                </Button>
                <Button variant="danger-subtle" size="sm" :disabled="!chosenPreset" @click="showDeletePreset = true">{{ t('dsp.presetDelete') }}</Button>
              </div>
            </div>
          </Card>

          <!-- advanced -->
          <Card :title="t('dsp.advancedSection')">
            <div class="grid gap-4 sm:grid-cols-2">
              <div>
                <p class="text-[10px] font-semibold text-text-muted uppercase tracking-wider mb-1">{{ t('dsp.samplerate') }}</p>
                <Select :model-value="settings.samplerate" :options="samplerateOptions" @update:model-value="setSamplerate" />
              </div>
              <div>
                <p class="text-[10px] font-semibold text-text-muted uppercase tracking-wider mb-1">{{ t('dsp.latencyProfile') }}</p>
                <Select :model-value="settings.chunksize" :options="chunkOptions" @update:model-value="setChunksize" />
              </div>
              <div class="sm:col-span-2">
                <NumField v-model="settings.latencyOffsetMs" :label="t('dsp.latencyOffset')" :min="-100" :max="500" :step="1" />
                <p class="mt-1 text-xs text-text-muted">{{ t('dsp.latencyOffsetHint') }}</p>
              </div>
            </div>
          </Card>
        </div>

        <!-- save bar -->
        <div
          class="fixed bottom-0 left-0 right-0 z-20 border-t border-line bg-brand-surface/95 backdrop-blur px-4 sm:px-8 py-3 transition-transform lg:left-64"
          :class="dirty ? 'translate-y-0' : 'translate-y-full'"
          :aria-hidden="!dirty"
        >
          <div class="mx-auto flex max-w-6xl items-center justify-end gap-3">
            <span
              class="mr-auto min-w-0 text-sm"
              :class="liveOn && liveError ? 'text-warning' : 'text-text-muted'"
              role="status"
              data-testid="dsp-unsaved"
            >{{ unsavedText }}</span>
            <Button variant="ghost" :disabled="saving || !dirty" @click="revert">{{ t('dsp.revert') }}</Button>
            <Button :loading="saving" :disabled="!dirty" data-testid="dsp-save" @click="save">{{ t('dsp.save') }}</Button>
          </div>
        </div>
      </template>
    </div>

    <Modal v-model="showImport" :title="t('dsp.importTitle')" size="lg">
      <div class="space-y-3">
        <p class="text-sm text-text-muted">{{ t('dsp.importDescription') }}</p>
        <textarea
          v-model="importText"
          rows="10"
          spellcheck="false"
          :aria-label="t('dsp.importTitle')"
          class="w-full rounded-xl border border-brand-primary/20 bg-brand-bg p-3 font-mono text-xs text-text-main outline-none focus:ring-2 focus:ring-brand-primary/50"
          placeholder="Filter 1: ON PK Fc 63.0 Hz Gain -4.5 dB Q 2.50"
        />
        <label class="inline-flex cursor-pointer items-center gap-2 text-sm text-brand-primary-text">
          <span class="material-symbols-outlined text-[1rem]" aria-hidden="true">upload_file</span>
          {{ t('dsp.importPick') }}
          <input type="file" accept=".txt,text/plain" class="sr-only" @change="pickFile" />
        </label>
      </div>
      <template #footer>
        <Button variant="ghost" @click="showImport = false">{{ t('dsp.importCancel') }}</Button>
        <Button :loading="importing" :disabled="!importText.trim()" @click="runImport">{{ t('dsp.importApply') }}</Button>
      </template>
    </Modal>

    <Modal v-model="showSavePreset" :title="t('dsp.presetSaveAs')" size="sm">
      <Input v-model="presetName" :label="t('dsp.presetName')" @keydown.enter="savePreset" />
      <template #footer>
        <Button variant="ghost" @click="showSavePreset = false">{{ t('dsp.importCancel') }}</Button>
        <Button :disabled="!presetName.trim()" @click="savePreset">{{ t('dsp.save') }}</Button>
      </template>
    </Modal>

    <Modal v-model="showDeletePreset" :title="t('dsp.presetDelete')" size="sm">
      <p class="text-sm">{{ chosenPreset?.name }}</p>
      <template #footer>
        <Button variant="ghost" @click="showDeletePreset = false">{{ t('dsp.importCancel') }}</Button>
        <Button variant="danger" @click="deletePreset">{{ t('dsp.presetDelete') }}</Button>
      </template>
    </Modal>
  </Layout>
</template>
