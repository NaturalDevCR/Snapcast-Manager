import { describe, it, expect, vi } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { createI18n } from 'vue-i18n';
import SnapcastChannelPicker from './SnapcastChannelPicker.vue';
import { useSystemStore } from '../stores/system';
import { fetchApi } from '../utils/api';
import enCommon from '../locales/en/common.json';

vi.mock('../utils/api', () => ({ fetchApi: vi.fn() }));
const tag = 'v0.35.0-naturaldevcr.beta.1';
async function setup(
  channel = 'official',
  releases: { tag: string; name?: string; notes: string }[] = [],
  pin = '',
) {
  vi.mocked(fetchApi).mockReset();
  const pinia = createPinia();
  setActivePinia(pinia);
  vi.mocked(fetchApi).mockImplementation(async (url: string) => {
    if (url === '/system/snapcast-channels') return { snapclient: { channel, tag: pin } };
    if (url.includes('snapcast-releases'))
      return {
        releases,
        arch: 'arm64',
        distro: 'bookworm',
        latestTag: 'v0.35.0-naturaldevcr.beta.7',
      };
    return {};
  });
  const wrapper = mount(SnapcastChannelPicker, {
    props: { pkg: 'snapclient' },
    global: {
      plugins: [
        pinia,
        createI18n({ legacy: false, locale: 'en', messages: { en: { common: enCommon } } }),
      ],
    },
  });
  await flushPromises();
  return { wrapper, system: useSystemStore() };
}

describe('Snapcast installation channels', () => {
  it('defaults to official without querying beta releases', async () => {
    const { wrapper } = await setup();
    expect(wrapper.find('select').element.value).toBe('official');
    expect(vi.mocked(fetchApi).mock.calls.some(([url]) => url.includes('snapcast-releases'))).toBe(
      false,
    );
  });
  it('shows release notes and pins a selected beta', async () => {
    const { wrapper } = await setup('beta', [{ tag, name: 'Beta 1', notes: 'ALSA recovery' }]);
    expect(wrapper.text()).toContain('ALSA recovery');
    await wrapper.findAll('select')[1]!.setValue(tag);
    await flushPromises();
    expect(fetchApi).toHaveBeenCalledWith(
      '/system/snapcast-channels/snapclient',
      expect.objectContaining({ body: JSON.stringify({ channel: 'beta', tag }) }),
    );
  });
  it('switches to official and installs without clearing configuration', async () => {
    const { wrapper, system } = await setup('beta', [{ tag, notes: 'ALSA recovery' }]);
    system.installedPackages.snapclient = true;
    const update = vi.spyOn(system, 'updatePackage').mockResolvedValue();
    await wrapper.find('select').setValue('official');
    await flushPromises();
    await wrapper.find('button').trigger('click');
    await flushPromises();
    expect(update).toHaveBeenCalledWith('snapclient', false);
  });
  it('installs a beta on a new device through the same configuration-preserving path', async () => {
    const { wrapper, system } = await setup('beta', [{ tag, notes: 'ALSA recovery' }]);
    const update = vi.spyOn(system, 'updatePackage').mockResolvedValue();
    await wrapper.find('button').trigger('click');
    await flushPromises();
    expect(update).toHaveBeenCalledWith('snapclient', false);
  });
  it('does not offer installation when no compatible beta exists', async () => {
    const { wrapper } = await setup('beta');
    expect(wrapper.text()).toContain('No beta packages available');
    expect(wrapper.find('button').attributes('disabled')).toBeDefined();
  });

  it('explains why a newer beta is missing on ARM', async () => {
    const { wrapper } = await setup('beta', [{ tag, notes: '' }]);
    expect(wrapper.text()).toContain('arm64');
    expect(wrapper.text()).toContain('bookworm');
    expect(wrapper.text()).toContain('beta.7');
    expect(wrapper.text()).toContain(tag);
  });

  it('requires a new selection when the saved release is no longer compatible', async () => {
    const { wrapper } = await setup(
      'beta',
      [{ tag, notes: 'Old release' }],
      'v0.35.0-naturaldevcr.beta.7',
    );
    expect(wrapper.find('button').element.disabled).toBe(true);
    expect(wrapper.find('[role="alert"]').text()).toContain('beta.7');
    expect(wrapper.text()).not.toContain('Old release');
    await wrapper.findAll('select')[1]!.setValue('');
    await flushPromises();
    expect(wrapper.find('button').element.disabled).toBe(false);
    expect(wrapper.text()).toContain('Old release');
  });

  it('keeps the working channel when no compatible release can be saved', async () => {
    const { wrapper } = await setup();
    await wrapper.find('select').setValue('beta');
    await flushPromises();
    expect(wrapper.text()).toContain('No beta packages available');
    expect(vi.mocked(fetchApi).mock.calls.some(([, options]) => options?.method === 'POST')).toBe(
      false,
    );
  });

  it('recovers from a release lookup error without reloading or saving an empty channel', async () => {
    const { wrapper } = await setup('official', [{ tag, notes: 'Recovered' }]);
    vi.mocked(fetchApi).mockRejectedValueOnce(new Error('GitHub unavailable'));
    await wrapper.find('select').setValue('beta');
    await flushPromises();
    expect(wrapper.text()).toContain('GitHub unavailable');
    expect(wrapper.text()).not.toContain('No beta packages available');
    await wrapper.get('button[data-retry]').trigger('click');
    await flushPromises();
    expect(wrapper.text()).toContain('Recovered');
    expect(wrapper.text()).not.toContain('GitHub unavailable');
  });

  it('restores the saved selection after a rejected preference change', async () => {
    const { wrapper } = await setup('beta', [{ tag, notes: '' }], tag);
    vi.mocked(fetchApi).mockRejectedValueOnce(new Error('System busy'));
    await wrapper.find('select').setValue('official');
    await flushPromises();
    expect(wrapper.text()).toContain('System busy');
    expect(wrapper.find('select').element.value).toBe('beta');
    expect(wrapper.findAll('select')[1]!.element.value).toBe(tag);
  });
});
