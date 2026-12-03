import { describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import OutputPicker from '../OutputPicker.vue';
import { createTestI18n } from '../../../test/mountView';
import { useSnapclientInstancesStore, type PhysicalOutput } from '../../../stores/snapclientInstances';

const outputs: PhysicalOutput[] = [
  { path: 'pci-0000:00:14.0-usb-0:1.2:1.0', port: 'USB 1.2', cardNumber: 1, cardId: 'A', cardName: 'USB-C to 3.5mm Headphone Jack Adapter', device: 0, deviceName: 'USB Audio', pcm: 'hw:1,0', inUseBy: null },
  { path: 'pci-0000:00:14.0-usb-0:1.3:1.0', port: 'USB 1.3', cardNumber: 2, cardId: 'A_1', cardName: 'USB-C to 3.5mm Headphone Jack Adapter', device: 0, deviceName: 'USB Audio', pcm: 'hw:2,0', inUseBy: { id: 'other', name: 'Spa 2' } },
];

function mountPicker(props: Partial<InstanceType<typeof OutputPicker>['$props']> = {}) {
  const pinia = createPinia();
  setActivePinia(pinia);
  return mount(OutputPicker, {
    props: { outputs, instanceId: null, zoneName: 'Spa 1', modelValue: null, confirmed: false, ...props },
    global: { plugins: [pinia, createTestI18n()] },
  });
}

describe('OutputPicker', () => {
  it('explains connected USB audio devices that have no sound card yet', () => {
    const w = mountPicker({
      outputs: [],
      silent: [
        { port: 'USB 1.4', product: 'USB-C to 3.5mm Headphone Jack Adapter', reason: 'no-plug' },
        { port: 'USB 2', product: 'USB DAC', reason: 'no-driver' },
      ],
    });
    const text = w.text();
    expect(text).toContain('USB-C to 3.5mm Headphone Jack Adapter on USB 1.4 has nothing plugged into its jack');
    expect(text).toContain('USB DAC on USB 2 has no ALSA driver loaded');
    expect(text).toContain('modprobe snd-usb-audio');
  });

  it('shows card, port, path and current PCM; disables ports used by other instances', () => {
    const w = mountPicker();
    const text = w.text();
    expect(text).toContain('USB-C to 3.5mm Headphone Jack Adapter');
    expect(text).toContain('USB 1.2');
    expect(text).toContain('pci-0000:00:14.0-usb-0:1.2:1.0');
    expect(text).toContain('hw:1,0 now');
    expect(text).toContain('In use by Spa 2');
    const radios = w.findAll('input[type="radio"]');
    expect((radios[1]!.element as HTMLInputElement).disabled).toBe(true);
  });

  it('lets an instance keep its own port', () => {
    const w = mountPicker({ instanceId: 'other' });
    const radios = w.findAll('input[type="radio"]');
    expect((radios[1]!.element as HTMLInputElement).disabled).toBe(false);
  });

  it('selecting a port emits it and clears the confirmation', async () => {
    const w = mountPicker({ confirmed: true });
    await w.findAll('input[type="radio"]')[0]!.setValue(true);
    expect(w.emitted('update:modelValue')![0]).toEqual([{ outputPath: outputs[0]!.path, outputDev: 0 }]);
    expect(w.emitted('update:confirmed')![0]).toEqual([false]);
  });

  it('confirmation stays disabled until the tone played on the selected port', async () => {
    const w = mountPicker({ modelValue: { outputPath: outputs[0]!.path, outputDev: 0 } });
    const store = useSnapclientInstancesStore();
    store.testOutputTone = vi.fn().mockResolvedValue({ pcm: 'hw:1,0' });
    const checkbox = () => w.find('input[type="checkbox"]').element as HTMLInputElement;
    expect(checkbox().disabled).toBe(true);

    await w.find('[data-test="test-tone"]').trigger('click');
    await flushPromises();
    expect(store.testOutputTone).toHaveBeenCalledWith({ outputPath: outputs[0]!.path, outputDev: 0, outputMode: 'stereo' });
    expect(w.text()).toContain('Played on hw:1,0');
    expect(checkbox().disabled).toBe(false);
    await w.find('input[type="checkbox"]').setValue(true);
    expect(w.emitted('update:confirmed')!.slice(-1)[0]).toEqual([true]);
    expect(w.text()).toContain('I heard the tone in Spa 1');
  });

  it('plays the tone in the output mode the form has chosen', async () => {
    const w = mountPicker({ modelValue: { outputPath: outputs[0]!.path, outputDev: 0 }, outputMode: 'balanced' });
    const store = useSnapclientInstancesStore();
    store.testOutputTone = vi.fn().mockResolvedValue({ pcm: 'snapmgr_balanced:CARD=1,DEV=0' });
    await w.find('[data-test="test-tone"]').trigger('click');
    await flushPromises();
    expect(store.testOutputTone).toHaveBeenCalledWith({ outputPath: outputs[0]!.path, outputDev: 0, outputMode: 'balanced' });
    expect(w.text()).toContain('Played on snapmgr_balanced:CARD=1,DEV=0');
  });

  it('shows the tone error and keeps the confirmation disabled', async () => {
    const w = mountPicker({ modelValue: { outputPath: outputs[0]!.path, outputDev: 0 } });
    const store = useSnapclientInstancesStore();
    store.testOutputTone = vi.fn().mockRejectedValue(new Error('Device or resource busy. Stop the instance that uses this output to test it.'));
    await w.find('[data-test="test-tone"]').trigger('click');
    await flushPromises();
    expect(w.text()).toContain('Tone failed: Device or resource busy');
    expect((w.find('input[type="checkbox"]').element as HTMLInputElement).disabled).toBe(true);
  });

  it('ignores a tone result that arrives after the selection moved to another port', async () => {
    const a = { outputPath: outputs[0]!.path, outputDev: 0 };
    const b = { outputPath: outputs[1]!.path, outputDev: 0 };
    const w = mountPicker({ modelValue: a, instanceId: 'other' });
    const store = useSnapclientInstancesStore();
    let resolveA!: (v: { pcm: string }) => void;
    store.testOutputTone = vi.fn().mockReturnValue(new Promise((r) => { resolveA = r; }));
    await w.find('[data-test="test-tone"]').trigger('click');
    await w.setProps({ modelValue: b });
    resolveA({ pcm: 'hw:1,0' });
    await flushPromises();
    expect(w.text()).not.toContain('Played on hw:1,0');
    expect((w.find('input[type="checkbox"]').element as HTMLInputElement).disabled).toBe(true);
  });

  it('ignores a late tone error from a port that is no longer selected', async () => {
    const a = { outputPath: outputs[0]!.path, outputDev: 0 };
    const b = { outputPath: outputs[1]!.path, outputDev: 0 };
    const w = mountPicker({ modelValue: a, instanceId: 'other' });
    const store = useSnapclientInstancesStore();
    let rejectA!: (e: Error) => void;
    store.testOutputTone = vi.fn().mockReturnValue(new Promise((_, r) => { rejectA = r; }));
    await w.find('[data-test="test-tone"]').trigger('click');
    await w.setProps({ modelValue: b });
    rejectA(new Error('boom'));
    await flushPromises();
    expect(w.text()).not.toContain('Tone failed');
  });

  it('playing again clears an earlier confirmation, even if the new tone fails', async () => {
    const w = mountPicker({ modelValue: { outputPath: outputs[0]!.path, outputDev: 0 } });
    const store = useSnapclientInstancesStore();
    store.testOutputTone = vi.fn().mockResolvedValue({ pcm: 'hw:1,0' });
    await w.find('[data-test="test-tone"]').trigger('click');
    await flushPromises();
    await w.find('input[type="checkbox"]').setValue(true);
    expect(w.emitted('update:confirmed')!.slice(-1)[0]).toEqual([true]);

    store.testOutputTone = vi.fn().mockRejectedValue(new Error('Device or resource busy'));
    await w.find('[data-test="test-tone"]').trigger('click');
    await flushPromises();
    expect(w.emitted('update:confirmed')!.slice(-1)[0]).toEqual([false]);
    expect((w.find('input[type="checkbox"]').element as HTMLInputElement).disabled).toBe(true);
  });
});
