import { describe, expect, it, vi, afterEach } from 'vitest';
import { mount } from '@vue/test-utils';
import MixerControlRow from '../MixerControlRow.vue';
import { createTestI18n } from '../../../test/mountView';
import type { MixerControl } from '../../../stores/alsaMixer';

const headphone: MixerControl = {
  name: 'Headphone',
  index: 0,
  volume: {
    min: 0,
    max: 87,
    channels: [
      { name: 'Front Left', value: 87, percent: 100, db: 0 },
      { name: 'Front Right', value: 60, percent: 69, db: -20.25 },
    ],
  },
  switch: { channels: [{ name: 'Front Left', on: false }, { name: 'Front Right', on: false }] },
  enumeration: null,
};
const autoMute: MixerControl = {
  name: 'Auto-Mute Mode',
  index: 0,
  volume: null,
  switch: null,
  enumeration: { items: ['Disabled', 'Enabled'], current: 'Enabled' },
};

function last(w: ReturnType<typeof mountRow>) {
  const events = w.emitted('change')!;
  return events[events.length - 1];
}

function mountRow(control: MixerControl) {
  return mount(MixerControlRow, { props: { control }, global: { plugins: [createTestI18n()] } });
}

afterEach(() => vi.useRealTimers());

describe('MixerControlRow', () => {
  it('shows the muted and L/R badges', () => {
    const w = mountRow(headphone);
    expect(w.find('[data-test="muted-badge"]').text()).toBe('Muted');
    expect(w.find('[data-test="differ-badge"]').text()).toBe('L/R differ');
  });

  it('turning the switch on emits an unmute', async () => {
    const w = mountRow(headphone);
    await w.find('[data-test="switch"] button').trigger('click');
    expect(w.emitted('change')![0]).toEqual([{ name: 'Headphone', index: 0, on: true }]);
  });

  it('the joined slider moves every channel, throttled while dragging and sent on release', async () => {
    vi.useFakeTimers();
    const w = mountRow(headphone);
    const slider = w.find('[data-test="volume"]');
    const drag = async (v: string) => {
      (slider.element as HTMLInputElement).value = v;
      await slider.trigger('input');
    };
    await drag('40');
    await drag('45');
    await drag('50');
    expect(w.emitted('change')).toEqual([[{ name: 'Headphone', index: 0, percent: 40 }]]);
    vi.advanceTimersByTime(200);
    expect(last(w)).toEqual([{ name: 'Headphone', index: 0, percent: 50 }]);
    (slider.element as HTMLInputElement).value = '55';
    await slider.trigger('change');
    expect(last(w)).toEqual([{ name: 'Headphone', index: 0, percent: 55 }]);
  });

  // The row is unmounted when the page switches cards; a drag value still
  // waiting for the throttle would otherwise be applied to the new card.
  it('drops a throttled drag value when it is unmounted', async () => {
    vi.useFakeTimers();
    const onChange = vi.fn();
    const w = mount(MixerControlRow, { props: { control: headphone, onChange }, global: { plugins: [createTestI18n()] } });
    const slider = w.find('[data-test="volume"]');
    for (const v of ['40', '50']) {
      (slider.element as HTMLInputElement).value = v;
      await slider.trigger('input');
    }
    w.unmount();
    vi.advanceTimersByTime(200);
    expect(onChange.mock.calls).toEqual([[{ name: 'Headphone', index: 0, percent: 40 }]]);
  });

  it('Adjust L/R sends one value per channel', async () => {
    const w = mountRow(headphone);
    await w.find('[data-test="toggle-channels"]').trigger('click');
    const sliders = w.findAll('[data-test="channels"] input[type="range"]');
    expect(sliders).toHaveLength(2);
    (sliders[1]!.element as HTMLInputElement).value = '80';
    await sliders[1]!.trigger('change');
    expect(last(w)).toEqual([{ name: 'Headphone', index: 0, percents: [100, 80] }]);
  });

  it('an enum shows its current item and no slider', () => {
    const w = mountRow(autoMute);
    expect(w.text()).toContain('Enabled');
    expect(w.find('[data-test="volume"]').exists()).toBe(false);
    expect(w.find('[data-test="switch"]').exists()).toBe(false);
  });
});
