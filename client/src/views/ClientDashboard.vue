<script setup lang="ts">
import { onMounted, ref, computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { useSystemStore } from '../stores/system';
import { useUIStore } from '../stores/ui';
import { useSnapclientInstancesStore, type SnapclientInstance } from '../stores/snapclientInstances';
import Layout from '../components/Layout.vue';
import ServiceCard from '../components/dashboard/ServiceCard.vue';
import SectionHeader from '../components/ui/SectionHeader.vue';
import Badge from '../components/ui/Badge.vue';
import PageHeader from '../components/ui/PageHeader.vue';
import Card from '../components/Card.vue';
import SnapcastChannelPicker from '../components/SnapcastChannelPicker.vue';
import ConfirmDestructive from '../components/ui/ConfirmDestructive.vue';
import EmptyState from '../components/ui/EmptyState.vue';
import Button from '../components/ui/Button.vue';
import JobLogPanel from '../components/JobLogPanel.vue';
import OutputPicker from '../components/snapclient/OutputPicker.vue';
import InstanceOutputSummary from '../components/snapclient/InstanceOutputSummary.vue';
import OutputDiagnostics from '../components/snapclient/OutputDiagnostics.vue';
import OutputModeSelect from '../components/snapclient/OutputModeSelect.vue';
import type { OutputMode } from '@shared/snapclientInstances';

const NOTES_MAX = 500;
import { useDspStore } from '../stores/dsp';

const { t } = useI18n({ useScope: 'global' });
const systemStore = useSystemStore();
const uiStore = useUIStore();
const instanceStore = useSnapclientInstancesStore();
const dspStore = useDspStore();

// ── Modal state ──────────────────────────────────────────────────────────────
const showModal = ref(false);
const editingInstance = ref<SnapclientInstance | null>(null);

type OutputSelection = { outputPath: string; outputDev: number };
const form = ref({ name: '', host: '127.0.0.1', port: 1704, hostId: '', notes: '', outputMode: 'stereo' as OutputMode });
const output = ref<OutputSelection | null>(null);
const outputConfirmed = ref(false);
// A legacy (name-based) instance keeps its output unless the user opts in.
const switchingToPhysical = ref(false);

const isLegacyEdit = computed(() => !!editingInstance.value && !editingInstance.value.outputPath);
const showPicker = computed(() => !isLegacyEdit.value || switchingToPhysical.value);

const outputChanged = computed(() => {
  const inst = editingInstance.value;
  if (!output.value) return false;
  return !inst || inst.outputPath !== output.value.outputPath || inst.outputDev !== output.value.outputDev;
});

const canSave = computed(() => {
  if (!form.value.name || instanceStore.loading) return false;
  if (isLegacyEdit.value && !switchingToPhysical.value) return true;
  if (!output.value) return false;
  return !outputChanged.value || outputConfirmed.value;
});

async function openCreate() {
  editingInstance.value = null;
  form.value = { name: '', host: '127.0.0.1', port: 1704, hostId: '', notes: '', outputMode: 'stereo' };
  output.value = null;
  outputConfirmed.value = false;
  switchingToPhysical.value = false;
  showModal.value = true;
  await instanceStore.fetchOutputs();
}

async function openEdit(inst: SnapclientInstance) {
  editingInstance.value = inst;
  form.value = {
    name: inst.name,
    host: inst.host,
    port: inst.port,
    hostId: inst.hostId || '',
    notes: inst.notes ?? '',
    outputMode: inst.outputMode ?? 'stereo',
  };
  output.value = inst.outputPath !== null && inst.outputDev !== null ? { outputPath: inst.outputPath, outputDev: inst.outputDev } : null;
  outputConfirmed.value = false;
  switchingToPhysical.value = false;
  showModal.value = true;
  await instanceStore.fetchOutputs();
}

function closeModal() {
  showModal.value = false;
  editingInstance.value = null;
}

async function submitForm() {
  if (!canSave.value) {
    uiStore.showToast(t('clientDashboard.nameAndDeviceRequired'), 'error');
    return;
  }
  const base = {
    name: form.value.name,
    host: form.value.host,
    port: form.value.port,
    // Sent even when empty, so clearing the field clears the saved ID.
    hostId: form.value.hostId.trim(),
    notes: form.value.notes,
    outputMode: form.value.outputMode,
  };
  const outputFields =
    output.value && outputChanged.value
      ? { outputPath: output.value.outputPath, outputDev: output.value.outputDev, confirmedTone: outputConfirmed.value }
      : {};
  try {
    if (editingInstance.value) {
      await instanceStore.updateInstance(editingInstance.value.id, { ...base, ...outputFields });
      uiStore.showToast(t('clientDashboard.instanceUpdated'), 'success');
    } else {
      await instanceStore.createInstance({ ...base, ...outputFields });
      uiStore.showToast(t('clientDashboard.instanceCreated'), 'success');
    }
    closeModal();
    await Promise.all([instanceStore.fetchInstances(), instanceStore.fetchOutputs()]);
    void loadDiagnostics();
  } catch (err: any) {
    uiStore.showToast(t('clientDashboard.errorToast') + err.message, 'error');
  }
}

async function handleInstanceTone(inst: SnapclientInstance) {
  try {
    const { pcm } = await instanceStore.testInstanceTone(inst.id);
    uiStore.showToast(t('clientDashboard.tonePlayed', { pcm }), 'success');
  } catch (err: any) {
    uiStore.showToast(t('clientDashboard.toneFailed', { error: err.message }), 'error');
  }
}

const diagLoading = ref(false);
const diagError = ref('');

async function loadDiagnostics() {
  diagLoading.value = true;
  diagError.value = '';
  try {
    await instanceStore.fetchDiagnostics();
  } catch (err: any) {
    diagError.value = err.message;
  } finally {
    diagLoading.value = false;
  }
}

function handleDiagnosticTone(id: string) {
  const inst = instanceStore.instances.find(i => i.id === id);
  if (inst) void handleInstanceTone(inst);
}

// ── Delete instance (destructive: deletes files) ────────────────────────
const showConfirmDeleteInstance = ref(false);
const pendingDeleteInstance = ref<SnapclientInstance | null>(null);

function confirmDeleteInstance(inst: SnapclientInstance) {
  pendingDeleteInstance.value = inst;
  showConfirmDeleteInstance.value = true;
}

async function handleDelete() {
  const inst = pendingDeleteInstance.value;
  if (!inst) return;
  try {
    await instanceStore.deleteInstance(inst.id);
    uiStore.showToast(t('clientDashboard.instanceDeleted', { name: inst.name }), 'success');
    await instanceStore.fetchOutputs();
    void loadDiagnostics();
  } catch (err: any) {
    uiStore.showToast(t('clientDashboard.deleteFailed') + err.message, 'error');
  } finally {
    pendingDeleteInstance.value = null;
  }
}

async function handleControl(inst: SnapclientInstance, action: 'start' | 'stop' | 'restart') {
  try {
    await instanceStore.controlInstance(inst.id, action);
    void loadDiagnostics();
  } catch (err: any) {
    const failedKey =
      action === 'start' ? 'clientDashboard.controlFailedStart' : action === 'stop' ? 'clientDashboard.controlFailedStop' : 'clientDashboard.controlFailedRestart';
    uiStore.showToast(t(failedKey, { name: inst.name }) + err.message, 'error');
  }
}

// ── Install ──────────────────────────────────────────────────────────────
// Re-read everything the page shows once the job ends, success or not:
// without this, snapclient kept showing as missing until a manual reload.
async function handleInstall() {
  try {
    await systemStore.installPackage('snapclient');
    uiStore.showToast(t('clientDashboard.snapclientInstalled'), 'success');
  } catch (err: any) {
    uiStore.showToast(t('clientDashboard.failedToast') + err.message, 'error');
  }
  await systemStore.refreshAll();
  await refreshOutputs();
}

async function refreshOutputs() {
  if (systemStore.installedPackages.snapclient) {
    await Promise.all([instanceStore.fetchInstances(), instanceStore.fetchOutputs()]);
    void loadDiagnostics();
  }
}

// ── Clean reinstall (destructive: deletes config first) ─────────────────
const showConfirmReinstall = ref(false);

function handleUpdate(clean = false) {
  if (clean) {
    showConfirmReinstall.value = true;
    return;
  }
  performUpdate(false);
}

async function performUpdate(clean: boolean) {
  try {
    await systemStore.updatePackage('snapclient', clean);
    uiStore.showToast(clean ? t('clientDashboard.snapclientReinstalled') : t('clientDashboard.snapclientUpdated'), 'success');
  } catch (err: any) {
    uiStore.showToast(t('clientDashboard.failedToast') + err.message, 'error');
  } finally {
    await refreshOutputs();
  }
}

// ── Uninstall (destructive: deletes all instances) ──────────────────────
const showConfirmUninstall = ref(false);

function handleUninstall() {
  showConfirmUninstall.value = true;
}

async function performUninstall() {
  try {
    await systemStore.uninstallPackage('snapclient');
    uiStore.showToast(t('clientDashboard.snapclientUninstalled'), 'success');
    await systemStore.refreshAll();
  } catch (err: any) {
    uiStore.showToast(t('clientDashboard.failedToast') + err.message, 'error');
  }
}

// ── CamillaDSP ───────────────────────────────────────────────────────────
const showConfirmRemoveDsp = ref(false);

async function installDsp() {
  try {
    await dspStore.install();
    uiStore.showToast(t('dsp.installed'), 'success');
    await instanceStore.fetchInstances();
  } catch (err) {
    uiStore.showToast(t('dsp.installFailed') + (err as Error).message, 'error');
  }
}

async function removeDsp() {
  try {
    await dspStore.uninstall();
    uiStore.showToast(t('dsp.removed'), 'success');
  } catch (err) {
    uiStore.showToast(t('clientDashboard.failedToast') + (err as Error).message, 'error');
  }
}

function dspBadge(inst: SnapclientInstance): { label: string; variant: 'success' | 'danger' | 'neutral' } {
  if (!inst.dsp?.enabled) return { label: t('dsp.badgeOff'), variant: 'neutral' };
  if (inst.dsp.status === 'failed') return { label: t('dsp.badgeFailed'), variant: 'danger' };
  return { label: t('dsp.badgeOn'), variant: 'success' };
}

async function refreshClient() {
  await Promise.all([systemStore.refreshAll(), dspStore.fetchStatus()]);
  await refreshOutputs();
}

onMounted(refreshClient);
</script>

<template>
  <Layout>
    <div class="relative min-h-[60vh] space-y-8">

      <PageHeader :title="t('clientDashboard.title')" :description="t('clientDashboard.subtitle')">
        <template #actions>
          <a class="font-semibold text-sm text-brand-primary-text" href="/client/calibration">{{ t('clientDashboard.calibration') }}</a>
          <Button variant="subtle" :loading="systemStore.loading" @click="refreshClient">
            <span v-if="!systemStore.loading" class="material-symbols-outlined text-[1.1rem]" aria-hidden="true">refresh</span>
            {{ t('clientDashboard.syncAll') }}
          </Button>
        </template>
      </PageHeader>

      <!-- systemStore.loading covers real background jobs (installPackage/
           updatePackage, e.g. snapclient) with a real log -- JobLogPanel.vue
           shows that log window. instanceStore.loading covers this view's
           OWN, log-less, synchronous instance operations (create/edit/
           restart a snapclient instance) -- kept as the original simple
           overlay, since there is no job log to show for those. -->
      <JobLogPanel />
      <div v-if="instanceStore.loading" class="fixed inset-0 z-50 flex items-center justify-center bg-brand-bg/40 backdrop-blur-sm pointer-events-none">
        <div class="bg-brand-surface/90 p-5 rounded-2xl shadow-2xl flex items-center space-x-3 border border-brand-primary/20 animate-in fade-in zoom-in duration-300 pointer-events-auto backdrop-blur-xl">
          <span class="material-symbols-outlined animate-spin text-brand-primary text-2xl">sync</span>
          <span class="text-sm font-bold text-text-main">{{ instanceStore.loadingMessage || t('clientDashboard.syncing') }}</span>
        </div>
      </div>

      <!-- ── Snapclient package ──────────────────────────────────────────
           Same ServiceCard as the server Dashboard. The release-channel
           picker (which carries its own install button) is collapsed so the
           card shows ONE install action instead of two. -->
      <section class="space-y-4">
        <SectionHeader :title="t('clientDashboard.snapclientPackage')" />
        <div class="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
          <ServiceCard
            :name="t('clientDashboard.snapclient')"
            icon="speaker"
            :description="t('clientDashboard.snapclientDescription')"
            :installed="systemStore.installedPackages.snapclient"
            :version="systemStore.packageVersions.snapclient"
            :available-version="systemStore.availableVersions.snapclient"
            :update-available="systemStore.updatesAvailable.snapclient"
            :busy="systemStore.loading"
            can-reinstall
            can-uninstall
            @install="handleInstall"
            @update="handleUpdate(false)"
            @reinstall="handleUpdate(true)"
            @uninstall="handleUninstall"
          >
            <details class="group rounded-xl border border-line bg-inset">
              <summary class="flex cursor-pointer list-none items-center justify-between px-3 py-2 text-xs font-semibold text-text-muted hover:text-text-main">
                {{ t('dashboard.releaseChannelLabel') }}
                <span class="material-symbols-outlined text-[1rem] transition-transform group-open:rotate-180" aria-hidden="true">expand_more</span>
              </summary>
              <div class="px-3 pb-3">
                <SnapcastChannelPicker pkg="snapclient" @finished="refreshOutputs" />
              </div>
            </details>
          </ServiceCard>

          <ServiceCard
            :name="t('dsp.serviceName')"
            icon="graphic_eq"
            :description="t('dsp.serviceDescription')"
            :installed="!!dspStore.status?.installed"
            :version="dspStore.status?.version ?? undefined"
            :available-version="dspStore.status?.latestVersion ?? undefined"
            :update-available="!!dspStore.status?.updateAvailable"
            :busy="systemStore.loading"
            :hide-install="!dspStore.status?.arch"
            can-reinstall
            can-uninstall
            @install="installDsp"
            @update="installDsp"
            @reinstall="installDsp"
            @uninstall="showConfirmRemoveDsp = true"
          >
            <div v-if="dspStore.status" class="space-y-1.5 text-[11px]" data-testid="dsp-service-details">
              <p v-if="!dspStore.status.arch" class="text-warning">{{ t('dsp.unsupportedArch') }}</p>
              <template v-else-if="dspStore.status.installed">
                <p class="flex items-center gap-1.5" :class="dspStore.status.loopbackLoaded ? 'text-success' : 'text-warning'">
                  <span class="material-symbols-outlined text-[0.95rem]" aria-hidden="true">{{ dspStore.status.loopbackLoaded ? 'check_circle' : 'warning' }}</span>
                  {{ dspStore.status.loopbackLoaded ? t('dsp.loopbackLoaded') : t('dsp.loopbackNotLoaded') }}
                </p>
                <p v-if="!dspStore.status.loopbackLoaded" class="text-text-muted">{{ t('dsp.loopbackRebootHint') }}</p>
                <p class="text-text-muted">{{ t('dsp.zonesUsingDsp', { count: dspStore.status.enabledCount, max: dspStore.status.maxInstances }) }}</p>
              </template>
            </div>
          </ServiceCard>
        </div>
      </section>

      <!-- ── Instances Section ────────────────────────────────────────── -->
      <template v-if="systemStore.installedPackages.snapclient">
        <section class="space-y-4">
          <SectionHeader :title="`${t('clientDashboard.outputInstances')} (${instanceStore.instances.length})`" :description="t('clientDashboard.outputInstancesDescription')">
            <template #action>
              <Button size="sm" :disabled="instanceStore.loading" @click="openCreate">
                <span class="material-symbols-outlined text-[1rem]" aria-hidden="true">add</span>
                {{ t('clientDashboard.newInstance') }}
              </Button>
            </template>
          </SectionHeader>

          <!-- Empty state -->
          <div v-if="instanceStore.instances.length === 0" class="rounded-2xl border border-line bg-inset">
            <EmptyState
              icon="speaker"
              :title="t('clientDashboard.noInstances')"
              :description="t('clientDashboard.noInstancesDescription')"
            >
              <template #action>
                <Button :disabled="instanceStore.loading" @click="openCreate">
                  <span class="material-symbols-outlined text-[1rem]" aria-hidden="true">add</span>
                  {{ t('clientDashboard.newInstance') }}
                </Button>
              </template>
            </EmptyState>
          </div>

          <!-- Instance cards -->
          <div v-else class="grid grid-cols-1 gap-5 sm:grid-cols-2 lg:grid-cols-3">
            <Card v-for="inst in instanceStore.instances" :key="inst.id" :title="inst.name">
              <template #icon>
                <span class="material-symbols-outlined">speaker</span>
              </template>
              <div class="space-y-3">
                <!-- Status row -->
                <div class="flex items-center justify-between">
                  <span class="text-[10px] font-semibold text-text-muted uppercase tracking-wider">{{ t('clientDashboard.status') }}</span>
                  <Badge :variant="inst.status === 'active' ? 'success' : inst.status === 'failed' ? 'danger' : 'warning'" size="sm">
                    {{ inst.status === 'active' ? t('dashboard.statusRunning') : inst.status === 'failed' ? t('dashboard.statusFailed') : t('dashboard.statusStopped') }}
                  </Badge>
                </div>
                <!-- DSP -->
                <div class="flex items-center justify-between">
                  <span class="text-[10px] font-semibold text-text-muted uppercase tracking-wider">DSP</span>
                  <Badge :variant="dspBadge(inst).variant" size="sm" data-testid="dsp-badge">{{ dspBadge(inst).label }}</Badge>
                </div>
                <!-- Server + Instance number -->
                <div class="flex items-center justify-between">
                  <span class="text-[10px] font-semibold text-text-muted uppercase tracking-wider">{{ t('clientDashboard.server') }}</span>
                  <span class="text-xs font-mono text-text-muted">{{ inst.host }}:{{ inst.port }}</span>
                </div>
                <div class="flex items-center justify-between">
                  <span class="text-[10px] font-semibold text-text-muted uppercase tracking-wider">{{ t('clientDashboard.instanceNumber') }}</span>
                  <span class="text-xs font-mono text-brand-primary">{{ inst.instanceNum }}</span>
                </div>
                <p
                  v-if="inst.notes"
                  data-test="instance-notes-text"
                  class="flex items-start gap-2 p-2.5 rounded-xl bg-inset border border-line text-xs text-text-main whitespace-pre-line break-words"
                >
                  <span class="material-symbols-outlined text-[0.95rem] text-text-muted" aria-hidden="true">description</span>
                  <span class="min-w-0">{{ inst.notes }}</span>
                </p>
                <!-- Soundcard -->
                <InstanceOutputSummary :instance="inst" @tone="handleInstanceTone(inst)" />

                <!-- Volume, mute and options of this zone's card live on the mixer page. -->
                <router-link
                  v-if="inst.mixerCard"
                  :to="{ path: '/client/mixer', query: { card: inst.mixerCard } }"
                  class="flex items-center justify-between px-3 py-2 rounded-xl border border-line bg-inset hover:bg-line transition-colors"
                  data-test="open-mixer"
                >
                  <span class="flex items-center gap-2">
                    <span class="material-symbols-outlined text-[0.95rem] text-brand-primary" aria-hidden="true">tune</span>
                    <span class="text-[10px] font-semibold text-text-muted uppercase tracking-wider">{{ t('clientDashboard.openMixer') }}</span>
                  </span>
                  <span class="material-symbols-outlined text-[0.85rem] text-text-muted" aria-hidden="true">arrow_forward</span>
                </router-link>

                <!-- Controls -->
                <div class="pt-3 border-t border-line space-y-2">
                  <div class="grid grid-cols-3 gap-2">
                    <button @click="handleControl(inst, 'restart')" class="py-2 bg-inset hover:bg-line text-text-main border border-line rounded-xl transition-all text-[10px] font-bold active:scale-95" :disabled="instanceStore.loading">{{ t('clientDashboard.restart') }}</button>
                    <button v-if="inst.status === 'active'" @click="handleControl(inst, 'stop')" class="py-2 bg-danger/10 hover:bg-danger/20 text-danger border border-danger/20 rounded-xl transition-all text-[10px] font-bold active:scale-95" :disabled="instanceStore.loading">{{ t('clientDashboard.stop') }}</button>
                    <button v-else @click="handleControl(inst, 'start')" class="py-2 bg-success/10 hover:bg-success/20 text-success border border-success/20 rounded-xl transition-all text-[10px] font-bold active:scale-95" :disabled="instanceStore.loading">{{ t('clientDashboard.start') }}</button>
                    <button @click="openEdit(inst)" class="py-2 bg-inset hover:bg-line text-text-main border border-line rounded-xl transition-all text-[10px] font-bold active:scale-95">{{ t('clientDashboard.edit') }}</button>
                  </div>
                  <RouterLink
                    v-if="dspStore.status?.installed || inst.dsp?.enabled"
                    :to="`/client/${inst.id}/dsp`"
                    class="flex w-full items-center justify-center gap-1.5 py-2 bg-brand-primary/10 hover:bg-brand-primary/20 text-brand-primary border border-brand-primary/20 rounded-xl transition-all text-[10px] font-bold active:scale-95"
                    data-testid="dsp-editor-link"
                  >
                    <span class="material-symbols-outlined text-[0.95rem]" aria-hidden="true">graphic_eq</span>
                    {{ t('dsp.openEditor') }}
                  </RouterLink>
                  <p v-else class="text-center text-[10px] text-text-muted">{{ t('dsp.openEditorHint') }}</p>
                  <button @click="confirmDeleteInstance(inst)" class="w-full py-2 bg-danger/5 hover:bg-danger/15 text-danger/60 hover:text-danger border border-danger/10 rounded-xl transition-all text-[10px] font-bold active:scale-95" :disabled="instanceStore.loading">
                    {{ t('clientDashboard.deleteInstance') }}
                  </button>
                </div>
              </div>
            </Card>
          </div>
        </section>

        <section v-if="instanceStore.instances.length > 0" class="space-y-4">
          <SectionHeader :title="t('clientDashboard.diagnostics')" :description="t('clientDashboard.diagnosticsDescription')" />
          <OutputDiagnostics
            :zones="instanceStore.diagnostics"
            :loading="diagLoading"
            :error="diagError"
            @refresh="loadDiagnostics"
            @tone="handleDiagnosticTone"
          />
        </section>
      </template>

      <!-- ── Create / Edit Modal ─────────────────────────────────────── -->
      <Transition enter-active-class="transition ease-out duration-200" enter-from-class="opacity-0" enter-to-class="opacity-100" leave-active-class="transition ease-in duration-150" leave-from-class="opacity-100" leave-to-class="opacity-0">
        <!-- Below lg the sticky header (h-14) paints over the page, so keep clear of it. -->
        <div v-if="showModal" class="fixed inset-0 z-50 flex items-center justify-center p-4 pt-[4.5rem] lg:pt-4">
          <div class="absolute inset-0 bg-black/70 backdrop-blur-sm" @click="closeModal"></div>
          <div data-test="instance-modal" class="relative flex flex-col max-h-full bg-brand-bg border border-line rounded-2xl shadow-2xl w-full max-w-lg animate-in zoom-in-95 duration-200">
            <div class="shrink-0 flex items-center justify-between px-6 py-4 border-b border-line">
              <h3 class="text-sm font-semibold text-text-main">{{ editingInstance ? t('clientDashboard.editInstance') : t('clientDashboard.newInstance') }}</h3>
              <button @click="closeModal" class="p-1.5 min-w-[40px] min-h-[40px] flex items-center justify-center rounded-lg hover:bg-line text-text-muted hover:text-text-main transition-colors" :aria-label="t('clientDashboard.close')">
                <span class="material-symbols-outlined text-[1.1rem]">close</span>
              </button>
            </div>

            <!-- Only the fields scroll; the title and buttons stay in view. -->
            <div class="min-h-0 overflow-y-auto overscroll-contain p-6 space-y-4">
              <!-- Name -->
              <div>
                <label class="text-[10px] font-semibold text-text-muted uppercase tracking-wider block mb-1.5">{{ t('clientDashboard.instanceName') }}</label>
                <input v-model="form.name" type="text" :placeholder="t('clientDashboard.namePlaceholder')" class="w-full bg-inset border border-line rounded-xl px-4 py-2.5 text-sm text-text-main placeholder:text-text-muted/60 focus:outline-none focus:border-brand-primary/50" />
              </div>

              <!-- Audio output -->
              <div>
                <label class="text-[10px] font-semibold text-text-muted uppercase tracking-wider block mb-1.5">{{ t('clientDashboard.audioOutputDevice') }}</label>
                <div v-if="isLegacyEdit && !switchingToPhysical" class="p-3 rounded-xl bg-inset border border-line space-y-2">
                  <p class="text-[11px] font-mono text-brand-primary break-all">{{ editingInstance?.soundcard }}</p>
                  <span class="block w-fit px-1.5 py-0.5 rounded bg-warning/10 border border-warning/20 text-warning text-[10px] font-semibold">{{ t('clientDashboard.byNameBadge') }}</span>
                  <button type="button" data-test="switch-to-physical" class="px-3 py-1.5 rounded-lg border border-line bg-brand-surface text-xs font-semibold text-text-main hover:bg-line" @click="switchingToPhysical = true">
                    {{ t('clientDashboard.switchToPhysical') }}
                  </button>
                </div>
                <OutputPicker
                  v-if="showPicker"
                  v-model="output"
                  v-model:confirmed="outputConfirmed"
                  :outputs="instanceStore.outputs"
                  :silent="instanceStore.silentUsbAudio"
                  :instance-id="editingInstance?.id ?? null"
                  :zone-name="form.name"
                  :output-mode="form.outputMode"
                />
              </div>

              <!-- Output mode -->
              <div>
                <label class="text-[10px] font-semibold text-text-muted uppercase tracking-wider block mb-1.5">{{ t('clientDashboard.outputMode') }}</label>
                <OutputModeSelect v-model="form.outputMode" />
              </div>

              <!-- Host + Port -->
              <div class="grid grid-cols-2 gap-3">
                <div>
                  <label class="text-[10px] font-semibold text-text-muted uppercase tracking-wider block mb-1.5">{{ t('clientDashboard.snapserverHost') }}</label>
                  <input v-model="form.host" type="text" placeholder="192.168.1.10" class="w-full bg-inset border border-line rounded-xl px-4 py-2.5 text-sm text-text-main placeholder:text-text-muted/60 focus:outline-none focus:border-brand-primary/50" />
                </div>
                <div>
                  <label class="text-[10px] font-semibold text-text-muted uppercase tracking-wider block mb-1.5">{{ t('clientDashboard.port') }}</label>
                  <input v-model.number="form.port" type="number" placeholder="1704" class="w-full bg-inset border border-line rounded-xl px-4 py-2.5 text-sm text-text-main placeholder:text-text-muted/60 focus:outline-none focus:border-brand-primary/50" />
                </div>
              </div>

              <!-- Host ID -->
              <div>
                <label class="text-[10px] font-semibold text-text-muted uppercase tracking-wider block mb-1.5">
                  <i18n-t keypath="clientDashboard.hostId">
                    <template #optional><span class="text-text-muted normal-case font-normal">({{ t('clientDashboard.optionalHint') }})</span></template>
                  </i18n-t>
                </label>
                <input v-model="form.hostId" type="text" :placeholder="t('clientDashboard.hostIdPlaceholder')" class="w-full bg-inset border border-line rounded-xl px-4 py-2.5 text-sm text-text-main placeholder:text-text-muted/60 focus:outline-none focus:border-brand-primary/50" />
              </div>

              <!-- Notes -->
              <div>
                <label for="instance-notes" class="flex justify-between text-[10px] font-semibold text-text-muted uppercase tracking-wider mb-1.5">
                  <span>{{ t('clientDashboard.notes') }} <span class="normal-case font-normal">({{ t('clientDashboard.notesOptional') }})</span></span>
                  <span class="font-mono normal-case">{{ t('clientDashboard.notesCount', { count: form.notes.length, max: NOTES_MAX }) }}</span>
                </label>
                <textarea
                  id="instance-notes"
                  v-model="form.notes"
                  data-test="instance-notes"
                  rows="3"
                  :maxlength="NOTES_MAX"
                  :placeholder="t('clientDashboard.notesPlaceholder')"
                  class="w-full bg-inset border border-line rounded-xl px-4 py-2.5 text-sm text-text-main placeholder:text-text-muted/60 focus:outline-none focus:border-brand-primary/50 resize-y"
                ></textarea>
              </div>
            </div>

            <div class="shrink-0 flex gap-3 px-6 py-4 border-t border-line">
              <button @click="closeModal" class="flex-1 py-3 bg-inset hover:bg-line text-text-muted hover:text-text-main border border-line rounded-xl text-xs font-semibold transition-all">{{ t('clientDashboard.cancel') }}</button>
              <button @click="submitForm" :disabled="!canSave" class="flex-1 py-3 bg-brand-primary hover:bg-brand-primary/80 text-white rounded-xl text-xs font-semibold transition-all shadow-xl shadow-brand-primary/30 border border-brand-primary/50 disabled:opacity-50 active:scale-95">
                {{ editingInstance ? t('clientDashboard.saveChanges') : t('clientDashboard.createInstance') }}
              </button>
            </div>
          </div>
        </div>
      </Transition>

      <!-- ── Destructive-action confirmations (Task 31) ─────────────────── -->
      <ConfirmDestructive
        v-model="showConfirmDeleteInstance"
        :title="t('clientDashboard.deleteInstance')"
        :message="t('clientDashboard.deleteInstanceMessage')"
        :entity-name="pendingDeleteInstance?.name ?? ''"
        :confirm-label="t('clientDashboard.delete')"
        @confirm="handleDelete"
      />

      <ConfirmDestructive
        v-model="showConfirmReinstall"
        :title="t('clientDashboard.cleanReinstallSnapclient')"
        :message="t('clientDashboard.reinstallMessage')"
        entity-name="snapclient"
        :confirm-label="t('clientDashboard.reinstall')"
        @confirm="performUpdate(true)"
      />

      <ConfirmDestructive
        v-model="showConfirmRemoveDsp"
        :title="t('dsp.removeTitle')"
        :message="t('dsp.removeMessage')"
        entity-name="camilladsp"
        :confirm-label="t('dsp.remove')"
        @confirm="removeDsp"
      />

      <ConfirmDestructive
        v-model="showConfirmUninstall"
        :title="t('clientDashboard.uninstallSnapclient')"
        :message="t('clientDashboard.uninstallMessage')"
        entity-name="snapclient"
        :confirm-label="t('clientDashboard.uninstall')"
        @confirm="performUninstall"
      />

    </div>
  </Layout>
</template>
