import { afterEach, describe, expect, it, vi } from 'vitest';
import { flushPromises } from '@vue/test-utils';
import AlsaMixer from '../AlsaMixer.vue';
import { mountSmokeTest } from '../../test/mountView';
import type { MixerCard, MixerControl } from '../../stores/alsaMixer';

const cards: MixerCard[] = [
  { number: 0, id: 'PCH', name: 'HDA Intel PCH', port: 'PCI 00:0e.0' },
  { number: 1, id: 'A', name: 'USB-C to 3.5mm Headphone Jack Adapter', port: 'USB 1.2' },
];

const master: MixerControl = {
  name: 'Master',
  index: 0,
  volume: { min: 0, max: 87, channels: [{ name: 'Mono', value: 0, percent: 0, db: -65.25 }] },
  switch: { channels: [{ name: 'Mono', on: false }] },
  enumeration: null,
};
const headset: MixerControl = {
  name: 'Headset',
  index: 0,
  volume: { min: 0, max: 120, channels: [{ name: 'Front Left', value: 103, percent: 86, db: -17 }, { name: 'Front Right', value: 103, percent: 86, db: -17 }] },
  switch: { channels: [{ name: 'Front Left', on: false }, { name: 'Front Right', on: false }] },
  enumeration: null,
};

function response(body: unknown, status = 200): Response {
  return {
    ok: status < 400,
    status,
    statusText: status < 400 ? 'OK' : 'Error',
    headers: { get: () => 'application/json' },
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

// Spa plays on card 1 (physical port, reported by number); nothing uses PCH.
const instances = [
  { id: 'i1', name: 'Spa', mixerCard: '1', notes: 'MZ-140Q input 1', outputMode: 'stereo' },
  { id: 'i2', name: 'Patio', mixerCard: null, notes: '', outputMode: 'stereo' },
];

function stubApi(opts: { controlsStatus?: number } = {}) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/alsa-mixer/cards')) return response({ cards });
    if (url.endsWith('/snapclient-instances')) return response({ instances });
    const m = /\/alsa-mixer\/cards\/([^/]+)\/controls$/.exec(url);
    if (m && init?.method === 'PUT') {
      const change = JSON.parse(String(init.body));
      const base = m[1] === 'A' ? headset : master;
      return response({ control: { ...base, switch: { channels: base.switch!.channels.map(c => ({ ...c, on: change.on })) } } });
    }
    if (m) {
      if (opts.controlsStatus) return response({ error: 'amixer not found' }, opts.controlsStatus);
      return response({ controls: m[1] === 'A' ? [headset] : [master] });
    }
    return response({});
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

afterEach(() => vi.unstubAllGlobals());

describe('AlsaMixer view', () => {
  it('opens the card named in ?card= and lists its controls', async () => {
    const fetchMock = stubApi();
    const wrapper = await mountSmokeTest(AlsaMixer, '/client/mixer?card=A');

    expect(wrapper.find('[data-test="card-tab-PCH"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="card-tab-A"]').attributes('aria-selected')).toBe('true');
    expect(wrapper.find('[data-test="mixer-control-Headset-0"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="mixer-control-Master-0"]').exists()).toBe(false);
    expect(fetchMock.mock.calls.map(([u]) => String(u))).toContain('/api/alsa-mixer/cards/A/controls');
  });

  it('accepts a card number in ?card= and defaults to the first card', async () => {
    stubApi();
    const byNumber = await mountSmokeTest(AlsaMixer, '/client/mixer?card=1');
    expect(byNumber.find('[data-test="card-tab-A"]').attributes('aria-selected')).toBe('true');

    const byDefault = await mountSmokeTest(AlsaMixer, '/client/mixer');
    expect(byDefault.find('[data-test="card-tab-PCH"]').attributes('aria-selected')).toBe('true');
    expect(byDefault.find('[data-test="mixer-control-Master-0"]').exists()).toBe(true);
  });

  it('switching tabs loads that card', async () => {
    const fetchMock = stubApi();
    const wrapper = await mountSmokeTest(AlsaMixer, '/client/mixer');
    await wrapper.find('[data-test="card-tab-A"]').trigger('click');
    await flushPromises();

    expect(wrapper.find('[data-test="mixer-control-Headset-0"]').exists()).toBe(true);
    expect(fetchMock.mock.calls.map(([u]) => String(u))).toContain('/api/alsa-mixer/cards/A/controls');
  });

  it('unmuting sends a PUT and shows the re-read control', async () => {
    const fetchMock = stubApi();
    const wrapper = await mountSmokeTest(AlsaMixer, '/client/mixer?card=PCH');
    expect(wrapper.find('[data-test="muted-badge"]').exists()).toBe(true);

    await wrapper.find('[data-test="switch"]').trigger('click');
    await flushPromises();

    const put = fetchMock.mock.calls.find(([, init]) => init?.method === 'PUT');
    expect(String(put![0])).toBe('/api/alsa-mixer/cards/PCH/controls');
    expect(JSON.parse(String(put![1]!.body))).toEqual({ name: 'Master', index: 0, on: true });
    expect(wrapper.find('[data-test="muted-badge"]').exists()).toBe(false);
  });

  it('shows the server error and the alsa-utils note when controls cannot be read', async () => {
    stubApi({ controlsStatus: 500 });
    const wrapper = await mountSmokeTest(AlsaMixer, '/client/mixer');
    const box = wrapper.find('[data-test="load-error"]');
    expect(box.exists()).toBe(true);
    expect(box.text()).toContain('amixer not found');
    expect(box.text()).toContain('alsa-utils');
  });

  it('names each card after the instances that play on it, with their notes', async () => {
    stubApi();
    const wrapper = await mountSmokeTest(AlsaMixer, '/client/mixer?card=A');

    const tab = wrapper.find('[data-test="card-tab-A"]');
    expect(tab.text()).toContain('Spa');
    expect(tab.text()).toContain('MZ-140Q input 1');
    expect(tab.text()).toContain('USB 1.2 · A');
    expect(wrapper.find('[data-test="card-tab-PCH"]').text()).toContain('No instance');
    expect(wrapper.find('[data-test="card-summary"]').text()).toContain('Used by Spa');

    const options = wrapper.findAll('[data-test="card-select"] option').map(o => o.text());
    expect(options).toEqual(['No instance — PCI 00:0e.0 · PCH', 'Spa — USB 1.2 · A']);
  });

  it('the dropdown for small screens switches the card', async () => {
    const fetchMock = stubApi();
    const wrapper = await mountSmokeTest(AlsaMixer, '/client/mixer?card=A');
    await wrapper.find('[data-test="card-select"]').setValue('PCH');
    await flushPromises();

    expect(wrapper.find('[data-test="card-tab-PCH"]').attributes('aria-selected')).toBe('true');
    expect(wrapper.find('[data-test="mixer-control-Master-0"]').exists()).toBe(true);
    expect(fetchMock.mock.calls.map(([u]) => String(u))).toContain('/api/alsa-mixer/cards/PCH/controls');
  });
});
