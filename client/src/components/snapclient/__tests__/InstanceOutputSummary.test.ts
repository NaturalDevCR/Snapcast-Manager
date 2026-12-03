import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import InstanceOutputSummary from '../InstanceOutputSummary.vue';
import { createTestI18n } from '../../../test/mountView';
import type { SnapclientInstance } from '../../../stores/snapclientInstances';

const base: SnapclientInstance = {
  id: 'i1', name: 'Spa 1', host: '127.0.0.1', port: 1704, soundcard: 'hw:1,0', hostId: null, instanceNum: 1,
  enabled: true, status: 'active', outputPath: 'pci-0000:00:14.0-usb-0:1.2:1.0', outputDev: 0, outputPort: 'USB 1.2',
  lastStart: null, mixerCard: '1', notes: '', outputMode: 'stereo',
};

function render(instance: Partial<SnapclientInstance>) {
  return mount(InstanceOutputSummary, { props: { instance: { ...base, ...instance } }, global: { plugins: [createTestI18n()] } });
}

describe('InstanceOutputSummary', () => {
  it('legacy instance: shows the name and the by-name badge', () => {
    const w = render({ outputPath: null, outputDev: null, outputPort: null, soundcard: 'hw:CARD=A_1,DEV=0' });
    expect(w.text()).toContain('hw:CARD=A_1,DEV=0');
    expect(w.text()).toContain('By name (may change after a reboot)');
  });

  it('shows the output mode only when it is not stereo', () => {
    expect(render({}).find('[data-test="output-mode-badge"]').exists()).toBe(false);
    expect(render({ outputMode: 'mono' }).find('[data-test="output-mode-badge"]').text()).toBe('Output mode: Mono');
    expect(render({ outputMode: 'balanced' }).find('[data-test="output-mode-badge"]').text()).toBe('Output mode: Balanced');
  });

  it('physical instance: shows the port and path', () => {
    const w = render({});
    expect(w.text()).toContain('USB 1.2');
    expect(w.text()).toContain('pci-0000:00:14.0-usb-0:1.2:1.0');
    expect(w.text()).toContain('Not started on this port yet');
  });

  it('shows the PCM of the last start', () => {
    const w = render({ lastStart: { status: 'running', path: base.outputPath!, port: 'USB 1.2', dev: 0, pcm: 'hw:2,0', at: '2026-12-02T14:32:00Z' } });
    expect(w.text()).toContain('hw:2,0 ·');
  });

  it('shows which port is missing', () => {
    const w = render({ lastStart: { status: 'missing', path: base.outputPath!, port: 'USB 1.2', dev: 0, pcm: null, at: '2026-12-02T14:32:00Z' } });
    expect(w.text()).toContain('Missing DAC on USB 1.2 (waiting)');
  });

  it('emits tone when the button is clicked', async () => {
    const w = render({});
    await w.find('[data-test="instance-tone"]').trigger('click');
    expect(w.emitted('tone')).toHaveLength(1);
  });
});
