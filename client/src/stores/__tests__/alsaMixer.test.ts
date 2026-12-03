import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { useAlsaMixerStore, type MixerControl } from '../alsaMixer';
import * as api from '../../utils/api';

function headset(percent: number): MixerControl {
  return {
    name: 'Headset',
    index: 0,
    volume: { min: 0, max: 120, channels: [{ name: 'Mono', value: percent, percent, db: null }] },
    switch: null,
    enumeration: null,
  };
}

// A fetchApi stub whose responses the test releases one by one, in any order.
function deferredApi() {
  const calls: { endpoint: string; resolve: (v: unknown) => void; reject: (e: Error) => void }[] = [];
  vi.spyOn(api, 'fetchApi').mockImplementation(
    (endpoint: string) =>
      new Promise((resolve, reject) => {
        calls.push({ endpoint, resolve, reject });
      }) as never,
  );
  return calls;
}

describe('useAlsaMixerStore', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.restoreAllMocks();
  });

  it('ignores a slower response for a card that is no longer open', async () => {
    const calls = deferredApi();
    const store = useAlsaMixerStore();

    const first = store.fetchControls('A');
    const second = store.fetchControls('A_1');
    calls[1]!.resolve({ controls: [headset(30)] });
    await second;
    calls[0]!.resolve({ controls: [headset(90)] });
    await first;

    expect(store.controls).toEqual([headset(30)]);
  });

  it('does not throw for a failed load of a card that is no longer open', async () => {
    const calls = deferredApi();
    const store = useAlsaMixerStore();

    const first = store.fetchControls('A');
    const second = store.fetchControls('A_1');
    calls[0]!.reject(new Error('amixer: Invalid card'));
    await expect(first).resolves.toBeUndefined();
    calls[1]!.resolve({ controls: [headset(30)] });
    await second;

    expect(store.controls).toEqual([headset(30)]);
  });

  it('clears the previous card\'s controls while another card loads', async () => {
    const calls = deferredApi();
    const store = useAlsaMixerStore();

    const first = store.fetchControls('A');
    calls[0]!.resolve({ controls: [headset(90)] });
    await first;
    void store.fetchControls('A_1');

    expect(store.controls).toEqual([]);
    expect(calls[1]!.endpoint).toBe('/alsa-mixer/cards/A_1/controls');
  });

  it('keeps a write\'s result out of another card\'s controls', async () => {
    const calls = deferredApi();
    const store = useAlsaMixerStore();

    const loadA = store.fetchControls('A');
    calls[0]!.resolve({ controls: [headset(90)] });
    await loadA;

    const write = store.setControl('A', { name: 'Headset', index: 0, percent: 50 });
    const loadA1 = store.fetchControls('A_1');
    calls[2]!.resolve({ controls: [headset(30)] });
    await loadA1;
    calls[1]!.resolve({ control: headset(50) });
    await write;

    expect(store.controls).toEqual([headset(30)]);
  });
});
