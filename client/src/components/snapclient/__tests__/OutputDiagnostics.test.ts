import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import OutputDiagnostics from '../OutputDiagnostics.vue';
import { createTestI18n } from '../../../test/mountView';
import type { ZoneDiagnosis } from '../../../stores/snapclientInstances';

const base: ZoneDiagnosis = {
  id: 'z1', name: 'Spa', savedOutput: 'pci-0000:00:14.0-usb-0:1.2:1.0', outputPort: 'USB 1.2', outputDev: 0,
  pcm: 'hw:1,0', serviceState: 'active', snapclientPid: 500, holder: null, stream: null, state: 'idle', warnings: [],
};

function render(zones: Partial<ZoneDiagnosis>[], extra: { loading?: boolean; error?: string } = {}) {
  return mount(OutputDiagnostics, {
    props: { zones: zones.map(z => ({ ...base, ...z })), loading: extra.loading ?? false, error: extra.error ?? '' },
    global: { plugins: [createTestI18n()] },
  });
}

describe('OutputDiagnostics', () => {
  it('running snapclient with a free PCM reads "Not playing", not an error', () => {
    const w = render([{}]);
    expect(w.text()).toContain('Not playing');
    expect(w.text()).toContain('Nobody');
    expect(w.text()).toContain('hw:1,0');
    expect(w.text()).toContain('500');
    expect(w.find('[data-test="diag-warning"]').exists()).toBe(false);
  });

  it('playing: shows the holder and the stream format', () => {
    const w = render([{
      state: 'playing',
      holder: { pid: 500, process: 'snapclient', instanceId: 'z1', instanceName: 'Spa' },
      stream: { format: 'S16_LE', rate: 48000, channels: 2 },
    }]);
    expect(w.text()).toContain('Playing');
    expect(w.text()).toContain('snapclient (PID 500)');
    expect(w.text()).toContain('S16_LE · 48000 Hz · 2 ch');
  });

  it('shows every warning kind', () => {
    const w = render([{
      warnings: [
        { kind: 'shared-pcm', pcm: 'hw:1,0', others: [{ id: 'z2', name: 'Cocina' }] },
        { kind: 'foreign-holder', pid: 700, process: 'pipewire', instanceName: null },
        { kind: 'foreign-holder', pid: 600, process: 'snapclient', instanceName: 'Cocina' },
        { kind: 'duplicate-client', hostId: 'wyse', instanceNum: 1, server: '127.0.0.1:1704', others: [{ id: 'z2', name: 'Cocina' }] },
      ],
    }]);
    const text = w.findAll('[data-test="diag-warning"]').map(n => n.text());
    expect(text).toEqual([
      'hw:1,0 is also the output of: Cocina',
      'Held by another process: pipewire (PID 700)',
      'Held by the snapclient of Cocina (PID 600)',
      'Same host ID wyse and instance 1 on 127.0.0.1:1704 as: Cocina',
    ]);
  });

  it('stopped zone without snapclient shows "Not running"', () => {
    const w = render([{ state: 'stopped', serviceState: 'inactive', snapclientPid: null }]);
    expect(w.text()).toContain('Stopped');
    expect(w.text()).toContain('Not running');
  });

  it('emits tone with the zone id and refresh', async () => {
    const w = render([{}]);
    await w.find('[data-test="diag-tone"]').trigger('click');
    await w.find('[data-test="diag-refresh"]').trigger('click');
    expect(w.emitted('tone')).toEqual([['z1']]);
    expect(w.emitted('refresh')).toHaveLength(1);
  });

  it('shows the load error and the empty state', () => {
    expect(render([], { error: 'boom' }).text()).toContain('Could not read the diagnostics: boom');
    expect(render([]).text()).toContain('No zones yet.');
  });
});
