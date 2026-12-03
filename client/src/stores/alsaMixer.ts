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

  /** Throws with the server's message; the page shows it. */
  async function fetchControls(cardId: string) {
    const data = await fetchApi<{ controls: MixerControl[] }>(`/alsa-mixer/cards/${encodeURIComponent(cardId)}/controls`);
    controls.value = data.controls;
  }

  /** Applies one change and replaces the control with the server's re-read. */
  async function setControl(cardId: string, change: MixerChange) {
    const data = await fetchApi<{ control: MixerControl }>(`/alsa-mixer/cards/${encodeURIComponent(cardId)}/controls`, {
      method: 'PUT',
      body: JSON.stringify(change),
    });
    const i = controls.value.findIndex(c => c.name === data.control.name && c.index === data.control.index);
    if (i >= 0) controls.value[i] = data.control;
    return data.control;
  }

  return { cards, controls, fetchCards, fetchControls, setControl };
});
