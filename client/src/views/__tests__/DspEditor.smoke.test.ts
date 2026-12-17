import { afterEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { createPinia } from 'pinia';
import { createMemoryHistory, createRouter } from 'vue-router';
import DspEditor from '../DspEditor.vue';
import { createTestI18n } from '../../test/mountView';
import * as api from '../../utils/api';

const settings = {
  channelMode: 'stereo',
  preampMode: 'auto',
  preampDb: 0,
  eq: [{ id: 'b1', enabled: true, type: 'peaking', freq: 100, gain: -4, q: 2 }],
  crossover: { highpass: { enabled: false, freq: 80, order: 4 }, lowpass: { enabled: false, freq: 80, order: 4 } },
  channels: [
    { trimDb: 0, delayMs: 0, invert: false, mute: false },
    { trimDb: 0, delayMs: 0, invert: false, mute: false },
  ],
  limiter: { enabled: true, clipLimitDb: -0.5, softClip: false },
  samplerate: 48000,
  chunksize: 1024,
  latencyOffsetMs: 0,
};

function view(over: Record<string, unknown> = {}) {
  return {
    instanceId: 'z1',
    instanceName: 'Kitchen',
    enabled: false,
    settings: JSON.parse(JSON.stringify(settings)),
    subdevice: null,
    port: null,
    latencyMs: 0,
    unitStatus: 'inactive',
    autoPreampDb: 0,
    ...over,
  };
}

function mockApi(status = { installed: true, enabledCount: 0, maxInstances: 8 }) {
  const calls: { url: string; opts?: RequestInit }[] = [];
  vi.spyOn(api, 'fetchApi').mockImplementation(async (url: string, opts?: RequestInit) => {
    calls.push({ url, opts });
    if (url === '/dsp/status') return status;
    if (url === '/dsp/presets') return { presets: [] };
    if (url === '/dsp/response') return { points: [{ f: 20, db: 0 }, { f: 20000, db: 0 }], peakDb: 0, autoPreampDb: 0 };
    if (url === '/dsp/instances/z1' && opts?.method === 'PUT') return view(JSON.parse(String(opts.body)));
    if (url === '/dsp/instances/z1') return view();
    throw new Error(`unexpected ${url}`);
  });
  return calls;
}

async function mountEditor() {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/client/:id/dsp', component: DspEditor },
      { path: '/:p(.*)*', component: { template: '<div />' } },
    ],
  });
  await router.push('/client/z1/dsp');
  await router.isReady();
  const wrapper = mount(DspEditor, { global: { plugins: [createPinia(), router, createTestI18n()] } });
  await flushPromises();
  return wrapper;
}

describe('DspEditor.vue', () => {
  afterEach(() => vi.restoreAllMocks());

  it('loads the instance and shows its bands', async () => {
    mockApi();
    const w = await mountEditor();
    expect(w.text()).toContain('DSP · Kitchen');
    expect(w.findAll('[data-testid="eq-row"]')).toHaveLength(1);
    expect(w.text()).toContain('Turn DSP on and save to see live levels and volume.');
  });

  it('draws the curve without asking the server and saves edits with PUT', async () => {
    const calls = mockApi();
    const w = await mountEditor();
    const pathBefore = w.get('[data-testid="response-path"]').attributes('d');
    expect(pathBefore).toMatch(/^M/);
    await w.get('[data-testid="add-band"]').trigger('click');
    await w.get('[data-testid="template-sub"]').trigger('click');
    // Recomputed in the browser, in the same tick: no wait, no request.
    expect(w.get('[data-testid="response-path"]').attributes('d')).not.toBe(pathBefore);
    expect(calls.some(c => c.url === '/dsp/response')).toBe(false);
    expect(w.findAll('[data-testid="eq-row"]')).toHaveLength(2);

    await w.get('[data-testid="dsp-save"]').trigger('click');
    await flushPromises();
    const put = calls.find(c => c.opts?.method === 'PUT');
    const body = JSON.parse(String(put!.opts!.body));
    expect(body.settings.eq).toHaveLength(2);
    expect(body.settings.crossover.lowpass).toEqual({ enabled: true, freq: 80, order: 4 });
  });

  it('breaks down the latency snapclient compensates, and flags channel delays', async () => {
    mockApi();
    vi.mocked(api.fetchApi).mockImplementation(async (url: string) => {
      if (url === '/dsp/status') return { installed: true, enabledCount: 1, maxInstances: 8 };
      if (url === '/dsp/presets') return { presets: [] };
      if (url === '/dsp/instances/z1') {
        const v = view({ enabled: true, subdevice: 0, port: 18740, latencyMs: 63, unitStatus: 'active' });
        v.settings.latencyOffsetMs = 20;
        v.settings.channels[1].delayMs = 5;
        return v;
      }
      if (url === '/dsp/instances/z1/live') {
        return { running: false, state: null, volumeDb: null, mute: null, processingLoad: null, clippedSamples: null };
      }
      throw new Error(`unexpected ${url}`);
    });
    const w = await mountEditor();
    const box = w.get('[data-testid="dsp-latency-breakdown"]').text();
    expect(box).toContain('CamillaDSP buffer43 ms');
    expect(box).toContain('Latency offset+20 ms');
    expect(box).toContain('snapclient compensates63 ms');
    expect(box).toContain('Channel delay (not compensated)L 0 · R 5 ms');
    expect(box).toContain('snapclient plays this output 63 ms early');
    expect(w.get('[data-testid="dsp-latency"]').text()).toBe('63 ms');
  });

  it('points to the Client page when CamillaDSP is not installed', async () => {
    mockApi({ installed: false, enabledCount: 0, maxInstances: 8 });
    const w = await mountEditor();
    expect(w.text()).toContain('CamillaDSP is not installed');
    expect(w.find('[data-testid="eq-row"]').exists()).toBe(false);
  });
});
