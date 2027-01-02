import { describe, expect, it, vi } from 'vitest';
import { DOMWrapper, flushPromises } from '@vue/test-utils';
import { nextTick } from 'vue';
import ClientDashboard from '../ClientDashboard.vue';
import { mountSmokeTest } from '../../test/mountView';
import { useSystemStore } from '../../stores/system';
import { useSnapclientInstancesStore } from '../../stores/snapclientInstances';
import { useUIStore } from '../../stores/ui';
import { useDspStore } from '../../stores/dsp';

// App.vue shows the toasts, so they are not part of this view's own text.
const toastText = () => useUIStore().toasts.map((toast) => toast.message).join('\n');

describe('ClientDashboard.vue', () => {
  it('mounts without throwing', async () => {
    const wrapper = await mountSmokeTest(ClientDashboard, '/client');
    expect(wrapper.exists()).toBe(true);
  });

  it('renders Spanish copy when locale is switched to "es"', async () => {
    const wrapper = await mountSmokeTest(ClientDashboard, '/client');
    useUIStore().setLocale('es');
    await nextTick();

    expect(wrapper.text()).toContain('Panel de Clientes');
    expect(wrapper.text()).toContain('Administra instancias de receptor de audio Snapclient.');
    expect(wrapper.text()).toContain('Actualizar');
    expect(wrapper.text()).toContain('No instalado');
  });

  // The page used to show snapclient as missing until a manual reload:
  // nothing refreshed the card, the instance list or the outputs after the
  // install job.
  it('refreshes the package card and the instance list after installing snapclient', async () => {
    const wrapper = await mountSmokeTest(ClientDashboard, '/client');
    const systemStore = useSystemStore();
    const instanceStore = useSnapclientInstancesStore();
    systemStore.installedPackages.snapclient = false;
    await nextTick();

    const install = vi.spyOn(systemStore, 'installPackage').mockImplementation(async () => {
      systemStore.installedPackages.snapclient = true;
    });
    const refresh = vi.spyOn(systemStore, 'refreshAll').mockResolvedValue();
    const fetchInstances = vi.spyOn(instanceStore, 'fetchInstances').mockResolvedValue();
    const fetchOutputs = vi.spyOn(instanceStore, 'fetchOutputs').mockResolvedValue(undefined as any);

    const button = wrapper.findAll('button').find((b) => b.text() === 'Install Snapclient');
    expect(button).toBeDefined();
    await button!.trigger('click');
    await flushPromises();

    expect(install).toHaveBeenCalledWith('snapclient');
    expect(refresh).toHaveBeenCalled();
    expect(fetchInstances).toHaveBeenCalled();
    expect(fetchOutputs).toHaveBeenCalled();
    expect(toastText()).toContain('snapclient installed successfully!');
  });

  it('shows the error and still re-reads the package state when the install job fails', async () => {
    const wrapper = await mountSmokeTest(ClientDashboard, '/client');
    const systemStore = useSystemStore();
    systemStore.installedPackages.snapclient = false;
    await nextTick();

    vi.spyOn(systemStore, 'installPackage').mockRejectedValue(new Error('boom'));
    const refresh = vi.spyOn(systemStore, 'refreshAll').mockResolvedValue();

    const button = wrapper.findAll('button').find((b) => b.text() === 'Install Snapclient');
    await button!.trigger('click');
    await flushPromises();

    expect(refresh).toHaveBeenCalled();
    expect(toastText()).toContain('Failed: boom');
  });

  // The per-instance volume sliders moved to the mixer page; the card links there.
  it('links an instance with a mixer card to that card on the mixer page', async () => {
    const wrapper = await mountSmokeTest(ClientDashboard, '/client');
    useSystemStore().installedPackages.snapclient = true;
    useSnapclientInstancesStore().instances = [
      { id: 'inst-1', name: 'Spa', host: '127.0.0.1', port: 1704, soundcard: 'hw:1,0', instanceNum: 0, status: 'active', mixerCard: 'A' } as any,
      { id: 'inst-2', name: 'Patio', host: '127.0.0.1', port: 1704, soundcard: 'default', instanceNum: 1, status: 'active' } as any,
    ];
    await nextTick();

    const links = wrapper.findAll('[data-test="open-mixer"]');
    expect(links).toHaveLength(1);
    expect(links[0]!.attributes('href')).toBe('/client/mixer?card=A');
    expect(links[0]!.text()).toContain('Open mixer');
  });

  it('shows an instance note on its card', async () => {
    const wrapper = await mountSmokeTest(ClientDashboard, '/client');
    useSystemStore().installedPackages.snapclient = true;
    useSnapclientInstancesStore().instances = [
      { id: 'inst-1', name: 'Spa', host: '127.0.0.1', port: 1704, soundcard: 'hw:1,0', instanceNum: 0, status: 'active', notes: 'MZ-140Q input 1\nTS cable', outputMode: 'mono' } as any,
      { id: 'inst-2', name: 'Patio', host: '127.0.0.1', port: 1704, soundcard: 'default', instanceNum: 1, status: 'active', notes: '' } as any,
    ];
    await nextTick();

    const notes = wrapper.findAll('[data-test="instance-notes-text"]');
    expect(notes).toHaveLength(1);
    expect(notes[0]!.text()).toContain('MZ-140Q input 1');
    expect(wrapper.find('[data-test="output-mode-badge"]').text()).toContain('Mono');
  });

  it('editing an instance sends its notes and output mode', async () => {
    const wrapper = await mountSmokeTest(ClientDashboard, '/client');
    const instanceStore = useSnapclientInstancesStore();
    useSystemStore().installedPackages.snapclient = true;
    instanceStore.instances = [
      { id: 'inst-1', name: 'Spa', host: '127.0.0.1', port: 1704, soundcard: 'hw:CARD=A,DEV=0', instanceNum: 0, status: 'active', outputPath: null, outputDev: null, notes: 'old', outputMode: 'stereo' } as any,
    ];
    await nextTick();
    vi.spyOn(instanceStore, 'fetchOutputs').mockResolvedValue(undefined as any);
    vi.spyOn(instanceStore, 'fetchInstances').mockResolvedValue();
    vi.spyOn(instanceStore, 'fetchDiagnostics').mockResolvedValue();
    const update = vi.spyOn(instanceStore, 'updateInstance').mockResolvedValue({} as any);

    await wrapper.findAll('button').find((b) => b.text() === 'Edit')!.trigger('click');
    await flushPromises();
    await wrapper.find('[data-test="instance-notes"]').setValue('Input 1, TS cable');
    await wrapper.find('[data-test="output-mode-mono"] input').setValue(true);
    await wrapper.findAll('button').find((b) => b.text() === 'Save Changes')!.trigger('click');
    await flushPromises();

    expect(update).toHaveBeenCalledWith('inst-1', expect.objectContaining({ notes: 'Input 1, TS cable', outputMode: 'mono' }));
  });

  // Task 31: instance deletion used to call window.confirm() directly. It
  // now opens ConfirmDestructive (type-the-name-to-confirm) instead -- this
  // is the representative real-view integration test for that primitive,
  // proving the full flow end to end: trigger click opens the dialog
  // without calling the API, a wrong typed name keeps confirm disabled and
  // still makes no API call, and only the exact name enables confirm and
  // fires the delete exactly once.
  describe('deleting an instance (ConfirmDestructive integration)', () => {
    async function setUpWithOneInstance() {
      const wrapper = await mountSmokeTest(ClientDashboard, '/client');
      const systemStore = useSystemStore();
      const instanceStore = useSnapclientInstancesStore();

      systemStore.installedPackages.snapclient = true;
      instanceStore.instances = [
        {
          id: 'inst-1',
          name: 'Living Room DAC',
          host: '127.0.0.1',
          port: 1704,
          soundcard: 'hw:0,0',
          instanceNum: 0,
          status: 'active',
        } as any,
      ];
      await nextTick();
      return wrapper;
    }

    function findDeleteTriggerButton(wrapper: Awaited<ReturnType<typeof setUpWithOneInstance>>) {
      return wrapper.findAll('button').find((b) => b.text() === 'Delete Instance');
    }

    function findDialogConfirmButton() {
      return new DOMWrapper(document.body)
        .findAll('button')
        .find((b) => b.text() === 'Delete');
    }

    it('does not call the delete API until the trigger is clicked, and not yet after it opens the dialog', async () => {
      const wrapper = await setUpWithOneInstance();
      const fetchMock = vi.mocked(fetch);
      fetchMock.mockClear();

      const trigger = findDeleteTriggerButton(wrapper);
      expect(trigger).toBeTruthy();
      await trigger!.trigger('click');
      await nextTick();

      expect(fetchMock).not.toHaveBeenCalled();
      // Dialog is now open with the instance's name required.
      expect(new DOMWrapper(document.body).text()).toContain('Living Room DAC');
    });

    it('keeps confirm disabled and makes no API call while the typed name is wrong', async () => {
      const wrapper = await setUpWithOneInstance();
      const fetchMock = vi.mocked(fetch);
      fetchMock.mockClear();

      await findDeleteTriggerButton(wrapper)!.trigger('click');
      await nextTick();

      const input = new DOMWrapper(document.body).find('input');
      await input.setValue('wrong name');

      const confirmButton = findDialogConfirmButton();
      expect(confirmButton?.attributes('disabled')).toBeDefined();

      await confirmButton?.trigger('click');
      await flushPromises();

      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('enables confirm on an exact name match and fires the delete API exactly once, then shows a success toast', async () => {
      const wrapper = await setUpWithOneInstance();
      const fetchMock = vi.mocked(fetch);
      fetchMock.mockClear();

      await findDeleteTriggerButton(wrapper)!.trigger('click');
      await nextTick();

      const input = new DOMWrapper(document.body).find('input');
      await input.setValue('Living Room DAC');

      const confirmButton = findDialogConfirmButton();
      expect(confirmButton?.attributes('disabled')).toBeUndefined();

      await confirmButton?.trigger('click');
      await flushPromises();

      // handleDelete() also calls instanceStore.fetchDevices() afterward (a
      // GET, existing behavior preserved), so assert the DELETE itself
      // fired exactly once rather than asserting fetch's total call count.
      const deleteCalls = fetchMock.mock.calls.filter(
        ([, options]) => (options as RequestInit | undefined)?.method === 'DELETE',
      );
      expect(deleteCalls).toHaveLength(1);
      expect(String(deleteCalls[0]![0])).toContain('/snapclient-instances/inst-1');

      expect(toastText()).toMatch(/deleted/i);
    });
  });

  it('shows the DSP state and an editor link on each instance once CamillaDSP is installed', async () => {
    const wrapper = await mountSmokeTest(ClientDashboard, '/client');
    useSystemStore().installedPackages.snapclient = true;
    useDspStore().status = {
      installed: true,
      version: '4.1.3',
      latestVersion: '4.1.3',
      updateAvailable: false,
      arch: 'linux-aarch64',
      loopbackLoaded: false,
      loopbackConfigured: true,
      enabledCount: 1,
      maxInstances: 8,
    };
    useSnapclientInstancesStore().instances = [
      { id: 'a', name: 'Kitchen', host: '127.0.0.1', port: 1704, soundcard: 'hw:0,0', instanceNum: 0, status: 'active', dsp: { enabled: true, status: 'active' } } as any,
      { id: 'b', name: 'Patio', host: '127.0.0.1', port: 1704, soundcard: 'hw:1,0', instanceNum: 1, status: 'active', dsp: { enabled: false, status: 'inactive' } } as any,
    ];
    await nextTick();

    expect(wrapper.findAll('[data-testid="dsp-badge"]').map(b => b.text())).toEqual(['DSP on', 'DSP off']);
    expect(wrapper.findAll('[data-testid="dsp-editor-link"]').map(l => l.attributes('href'))).toEqual(['/client/a/dsp', '/client/b/dsp']);
    expect(wrapper.get('[data-testid="dsp-service-details"]').text()).toContain('ALSA loopback not loaded');
    expect(wrapper.text()).toContain('1 of 8 instances use DSP');
  });
});

it('refreshes audio outputs after a beta installation from the channel picker', async () => {
  const fallback = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation(async (url, options) => {
    if (url === '/api/system/snapcast-channels') {
      return Response.json({ snapclient: { channel: 'beta' } });
    }
    if (url === '/api/system/snapcast-releases/snapclient') {
      return Response.json({ releases: [{ tag: 'v0.35.0-naturaldevcr.beta.4' }] });
    }
    return fallback(url, options);
  });
  const wrapper = await mountSmokeTest(ClientDashboard, '/client');
  const system = useSystemStore();
  const instances = useSnapclientInstancesStore();
  vi.spyOn(system, 'updatePackage').mockImplementation(async () => {
    system.installedPackages.snapclient = true;
  });
  const outputs = vi.spyOn(instances, 'fetchOutputs').mockResolvedValue();
  const reload = vi.spyOn(instances, 'fetchInstances').mockResolvedValue();
  await wrapper.get('details button').trigger('click');
  await flushPromises();
  expect(outputs).toHaveBeenCalled();
  expect(reload).toHaveBeenCalled();
});
