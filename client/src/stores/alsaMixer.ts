// The ALSA mixer page's state (GET/PUT /api/alsa-mixer).
import { defineStore } from 'pinia';
import { ref } from 'vue';
import { fetchApi } from '../utils/api';
import type { MixerCard, MixerChange, MixerControl } from '@shared/alsaMixer';

export type { MixerCard, MixerChange, MixerControl };

export const useAlsaMixerStore = defineStore('alsaMixer', () => {
  const cards = ref<MixerCard[]>([]);
  const controls = ref<MixerControl[]>([]);

  async function fetchCards() {
    const data = await fetchApi<{ cards: MixerCard[] }>('/alsa-mixer/cards');
    cards.value = data.cards;
  }

  // The card whose controls are shown, and the number of the latest load.
  // A response that arrives after the page moved to another card, or after
  // a newer load of the same card, is dropped instead of shown.
  const cardId = ref<string | null>(null);
  let loadSeq = 0;

  /** Throws with the server's message for the open card; the page shows it. */
  async function fetchControls(id: string) {
    if (id !== cardId.value) controls.value = [];
    cardId.value = id;
    const seq = ++loadSeq;
    try {
      const data = await fetchApi<{ controls: MixerControl[] }>(`/alsa-mixer/cards/${encodeURIComponent(id)}/controls`);
      if (seq === loadSeq) controls.value = data.controls;
    } catch (err) {
      if (seq === loadSeq) throw err;
    }
  }

  /** Applies one change and, if that card is still open, shows the server's re-read. */
  async function setControl(id: string, change: MixerChange) {
    const data = await fetchApi<{ control: MixerControl }>(`/alsa-mixer/cards/${encodeURIComponent(id)}/controls`, {
      method: 'PUT',
      body: JSON.stringify(change),
    });
    if (id === cardId.value) {
      const i = controls.value.findIndex(c => c.name === data.control.name && c.index === data.control.index);
      if (i >= 0) controls.value[i] = data.control;
    }
    return data.control;
  }

  return { cards, controls, cardId, fetchCards, fetchControls, setControl };
});
