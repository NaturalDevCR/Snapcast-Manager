import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia, type Pinia } from 'pinia';
import SpeakerRow from '../SpeakerRow.vue';
import { createTestI18n } from '../../../test/mountView';
import { useSnapcastStore, type SnapcastClient } from '../../../stores/snapcast';

const speaker = (over: Partial<SnapcastClient> = {}): SnapcastClient => ({
  id: 'host#2',
  connected: true,
  host: { name: 'pi', ip: '10.0.0.2', mac: '', os: 'Linux' },
  config: { name: 'Patio', latency: 20, volume: { percent: 50, muted: false } },
  ...over,
});

let pinia: Pinia;

function mountRow(client = speaker(), shared = true) {
  return mount(SpeakerRow, {
    props: { client, shared, zoneId: 'g1', zoneOptions: [{ value: 'g1', label: 'Patio' }, { value: 'g2', label: 'Kitchen' }] },
    global: { plugins: [pinia, createTestI18n()] },
    attachTo: document.body,
  });
}

describe('SpeakerRow.vue', () => {
  beforeEach(() => {
    pinia = createPinia();
    setActivePinia(pinia);
  });

  it('Enter renames once, Escape not at all', async () => {
    const rename = vi.spyOn(useSnapcastStore(), 'setClientName').mockResolvedValue(true);
    const row = mountRow();

    await row.get('[aria-label="Rename Patio"]').trigger('click');
    await row.get('input[type="text"]').setValue('Garden');
    await row.get('input[type="text"]').trigger('keydown', { key: 'Escape' });
    expect(row.find('input[type="text"]').exists()).toBe(false);
    expect(rename).not.toHaveBeenCalled();

    await row.get('[aria-label="Rename Patio"]').trigger('click');
    await row.get('input[type="text"]').setValue('Garden');
    await row.get('input[type="text"]').trigger('keydown', { key: 'Enter' });
    await flushPromises();
    expect(rename.mock.calls).toEqual([['host#2', 'Garden']]);
    row.unmount();
  });

  it('sets the latency, and goes back to the current one when the value is not usable', async () => {
    const setLatency = vi.spyOn(useSnapcastStore(), 'setClientLatency').mockResolvedValue(true);
    const row = mountRow();
    await row.get('[aria-label="Adjust Patio"]').trigger('click');
    const input = row.get<HTMLInputElement>('input[type="number"]');

    await input.setValue('120');
    await input.trigger('change');
    expect(setLatency).toHaveBeenCalledWith('host#2', 120);

    setLatency.mockClear();
    for (const bad of ['', '1.5', '99999']) {
      await input.setValue(bad);
      await flushPromises();
      expect(input.element.value).toBe('20');
    }
    expect(setLatency).not.toHaveBeenCalled();
    row.unmount();
  });

  it('asks to move to another zone or to one of its own', async () => {
    const row = mountRow();
    await row.get('[aria-label="Adjust Patio"]').trigger('click');
    for (const label of ['Kitchen', 'A zone of its own']) {
      await row.get('[aria-haspopup="listbox"]').trigger('click');
      Array.from(document.body.querySelectorAll<HTMLElement>('[role="option"]')).find((o) => o.textContent?.includes(label))!.click();
      await flushPromises();
    }
    expect(row.emitted('move')).toEqual([['g2'], [null]]);
    row.unmount();
  });

  it('only a disconnected speaker can be forgotten, after confirming', async () => {
    const remove = vi.spyOn(useSnapcastStore(), 'deleteClient').mockResolvedValue(true);
    const row = mountRow();
    await row.get('[aria-label="Adjust Patio"]').trigger('click');
    expect(row.text()).not.toContain('Forget speaker');

    await row.setProps({ client: speaker({ connected: false }) });
    await row.findAll('button').find((b) => b.text() === 'Forget speaker')!.trigger('click');
    await flushPromises();
    expect(remove).not.toHaveBeenCalled();
    Array.from(document.body.querySelectorAll<HTMLElement>('[role="dialog"] button')).find((b) => b.textContent?.trim() === 'Forget speaker')!.click();
    expect(remove).toHaveBeenCalledWith('host#2');
    row.unmount();
  });
});
