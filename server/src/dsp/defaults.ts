import type { ChannelSettings, DspSettings } from '@shared/dsp';

/** Snd-aloop gives 8 substreams per card, so at most 8 DSP instances per host. */
export const DSP_MAX_SUBDEVICES = 8;
/** WebSocket port of the DSP on substream N is DSP_BASE_PORT + N. */
export const DSP_BASE_PORT = 18740;
export const DSP_MAX_EQ_BANDS = 20;

function neutralChannel(): ChannelSettings {
  return { trimDb: 0, delayMs: 0, invert: false, mute: false };
}

/** Settings a zone gets the first time its DSP page is opened: audibly a no-op. */
export function defaultDspSettings(): DspSettings {
  return {
    channelMode: 'stereo',
    preampMode: 'auto',
    preampDb: 0,
    eq: [],
    crossover: {
      highpass: { enabled: false, freq: 80, order: 4 },
      lowpass: { enabled: false, freq: 80, order: 4 },
    },
    channels: [neutralChannel(), neutralChannel()],
    limiter: { enabled: true, clipLimitDb: -0.5, softClip: false },
    samplerate: 48000,
    chunksize: 1024,
    latencyOffsetMs: 0,
  };
}
