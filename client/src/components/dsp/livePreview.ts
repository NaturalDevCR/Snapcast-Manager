// Sends the editor's draft to the running DSP while it is being edited.
//
// One request at a time, newest draft wins: a drag makes a change every
// frame, but only the latest one is worth hearing, and requests that overlap
// could arrive out of order and leave an old draft playing.

import type { DspSettings } from '@shared/dsp';

export interface LivePreview {
  /** Plays this draft as soon as the previous request is done. */
  push(settings: DspSettings): void;
  /** Drops what is waiting and resolves once nothing is in flight. */
  settle(): Promise<void>;
  /** Records what the DSP plays now; `null` when that is not known. */
  setPlaying(settings: DspSettings | null): void;
  /** Whether the DSP plays exactly this, with nothing else on its way. */
  isPlaying(settings: DspSettings): boolean;
}

export function createLivePreview(
  send: (settings: DspSettings) => Promise<unknown>,
  onResult: (error: unknown) => void,
  gapMs = 40,
): LivePreview {
  let playing: string | null = null;
  let waiting: string | null = null;
  let inFlight: Promise<void> | null = null;
  let gap: ReturnType<typeof setTimeout> | null = null;

  function pump() {
    if (inFlight || gap || waiting === null) return;
    const next = waiting;
    waiting = null;
    if (next === playing) {
      onResult(null);
      return;
    }
    inFlight = send(JSON.parse(next))
      .then(
        () => {
          playing = next;
          onResult(null);
        },
        err => {
          playing = null;
          onResult(err);
        },
      )
      .finally(() => {
        inFlight = null;
        gap = setTimeout(() => {
          gap = null;
          pump();
        }, gapMs);
      });
  }

  return {
    push(settings) {
      waiting = JSON.stringify(settings);
      pump();
    },
    async settle() {
      waiting = null;
      await inFlight;
    },
    setPlaying(settings) {
      playing = settings && JSON.stringify(settings);
    },
    isPlaying(settings) {
      return !inFlight && waiting === null && playing === JSON.stringify(settings);
    },
  };
}
