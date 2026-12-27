// Builds a zone's CamillaDSP (v4) config from its DspSettings. Pure: no I/O.
//
// The file is written as JSON with one YAML comment line on top. JSON is valid
// YAML, so CamillaDSP reads it as is and the server needs no YAML library.
//
// Main volume and mute are not part of the file: they are CamillaDSP's Main
// fader, changed over the WebSocket and kept across restarts by the
// statefile (see services/dsp.ts).

import type { DspSettings, EqBandType } from '@shared/dsp';
import { autoPreampDb } from './response';
import { DSP_BASE_PORT } from './defaults';

export interface CamillaDevice {
  type: 'Alsa';
  channels: number;
  device: string;
  format?: string;
}

export interface CamillaMixerSource {
  channel: number;
  gain: number;
  inverted: boolean;
}

export interface CamillaMixer {
  channels: { in: number; out: number };
  mapping: { dest: number; sources: CamillaMixerSource[] }[];
}

export interface CamillaFilter {
  type: string;
  parameters: Record<string, unknown>;
}

export type CamillaPipelineStep =
  | { type: 'Mixer'; name: string }
  | { type: 'Filter'; channels: number[]; names: string[] };

export interface CamillaConfig {
  title: string;
  devices: {
    samplerate: number;
    chunksize: number;
    target_level: number;
    adjust_period: number;
    enable_rate_adjust: boolean;
    capture: CamillaDevice;
    playback: CamillaDevice;
  };
  mixers?: Record<string, CamillaMixer>;
  filters?: Record<string, CamillaFilter>;
  pipeline: CamillaPipelineStep[];
}

export interface CamillaContext {
  /** snd-aloop substream owned by this zone. */
  subdevice: number;
  /** The zone's real output, e.g. hw:CARD=DAC,DEV=0. */
  playbackDevice: string;
  title: string;
}

/** Where snapclient plays when its zone has DSP. */
export function loopbackPlaybackDevice(subdevice: number): string {
  return `hw:CARD=Loopback,DEV=1,SUBDEV=${subdevice}`;
}

/** Where CamillaDSP captures from: the other end of the same substream. */
export function loopbackCaptureDevice(subdevice: number): string {
  return `hw:CARD=Loopback,DEV=0,SUBDEV=${subdevice}`;
}

export function dspPort(subdevice: number): number {
  return DSP_BASE_PORT + subdevice;
}

/**
 * Delay CamillaDSP adds: one capture chunk plus the rate-adjust buffer
 * target (target_level = chunksize), rounded up, plus the user's offset.
 * Passed to snapclient as --latency so the zone stays in sync with others.
 */
export function dspLatencyMs(settings: DspSettings): number {
  const computed = Math.ceil((1000 * 2 * settings.chunksize) / settings.samplerate);
  return Math.max(0, computed + settings.latencyOffsetMs);
}

const BIQUAD_TYPE: Record<EqBandType, string> = {
  peaking: 'Peaking',
  lowshelf: 'Lowshelf',
  highshelf: 'Highshelf',
  lowpass: 'Lowpass',
  highpass: 'Highpass',
  notch: 'Notch',
  allpass: 'Allpass',
};

const MONO_GAIN_DB = -6.02;

function channelModeMixer(mode: DspSettings['channelMode']): CamillaMixer | null {
  const src = (channel: number, gain = 0): CamillaMixerSource => ({ channel, gain, inverted: false });
  let sources: [CamillaMixerSource[], CamillaMixerSource[]];
  switch (mode) {
    case 'stereo':
      return null;
    case 'mono': {
      const both = () => [src(0, MONO_GAIN_DB), src(1, MONO_GAIN_DB)];
      sources = [both(), both()];
      break;
    }
    case 'left':
      sources = [[src(0)], [src(0)]];
      break;
    case 'right':
      sources = [[src(1)], [src(1)]];
      break;
    case 'swap':
      sources = [[src(1)], [src(0)]];
      break;
  }
  return {
    channels: { in: 2, out: 2 },
    mapping: [
      { dest: 0, sources: sources[0] },
      { dest: 1, sources: sources[1] },
    ],
  };
}

function biquadParameters(type: EqBandType, freq: number, gain: number, q: number): Record<string, unknown> {
  const t = BIQUAD_TYPE[type];
  if (type === 'lowpass' || type === 'highpass' || type === 'notch' || type === 'allpass') return { type: t, freq, q };
  return { type: t, freq, gain, q };
}

export function buildCamillaConfig(settings: DspSettings, ctx: CamillaContext): CamillaConfig {
  const filters: Record<string, CamillaFilter> = {};
  const mixers: Record<string, CamillaMixer> = {};
  const pipeline: CamillaPipelineStep[] = [];

  const mixer = channelModeMixer(settings.channelMode);
  if (mixer) {
    mixers.channel_mode = mixer;
    pipeline.push({ type: 'Mixer', name: 'channel_mode' });
  }

  const shared: string[] = [];

  const preamp = settings.preampMode === 'auto' ? autoPreampDb(settings) : settings.preampDb;
  if (preamp !== 0) {
    filters.preamp = { type: 'Gain', parameters: { gain: preamp, inverted: false, scale: 'dB' } };
    shared.push('preamp');
  }

  settings.eq
    .filter(b => b.enabled)
    .forEach((b, i) => {
      const name = `eq_${i + 1}`;
      filters[name] = { type: 'Biquad', parameters: biquadParameters(b.type, b.freq, b.gain, b.q) };
      shared.push(name);
    });

  const { highpass, lowpass } = settings.crossover;
  if (highpass.enabled) {
    filters.crossover_hp = {
      type: 'BiquadCombo',
      parameters: { type: 'LinkwitzRileyHighpass', freq: highpass.freq, order: highpass.order },
    };
    shared.push('crossover_hp');
  }
  if (lowpass.enabled) {
    filters.crossover_lp = {
      type: 'BiquadCombo',
      parameters: { type: 'LinkwitzRileyLowpass', freq: lowpass.freq, order: lowpass.order },
    };
    shared.push('crossover_lp');
  }

  if (shared.length > 0) pipeline.push({ type: 'Filter', channels: [0, 1], names: shared });

  settings.channels.forEach((ch, index) => {
    const side = index === 0 ? 'l' : 'r';
    const names: string[] = [];
    if (ch.trimDb !== 0 || ch.invert || ch.mute) {
      filters[`trim_${side}`] = {
        type: 'Gain',
        parameters: { gain: ch.trimDb, inverted: ch.invert, mute: ch.mute, scale: 'dB' },
      };
      names.push(`trim_${side}`);
    }
    if (ch.delayMs > 0) {
      filters[`delay_${side}`] = { type: 'Delay', parameters: { delay: ch.delayMs, unit: 'ms', subsample: false } };
      names.push(`delay_${side}`);
    }
    if (names.length > 0) pipeline.push({ type: 'Filter', channels: [index], names });
  });

  if (settings.limiter.enabled) {
    filters.limiter = {
      type: 'Limiter',
      parameters: { clip_limit: settings.limiter.clipLimitDb, soft_clip: settings.limiter.softClip },
    };
    pipeline.push({ type: 'Filter', channels: [0, 1], names: ['limiter'] });
  }

  const config: CamillaConfig = {
    title: ctx.title,
    devices: {
      samplerate: settings.samplerate,
      chunksize: settings.chunksize,
      target_level: settings.chunksize,
      adjust_period: 10,
      enable_rate_adjust: true,
      capture: { type: 'Alsa', channels: 2, device: loopbackCaptureDevice(ctx.subdevice), format: 'S32_LE' },
      // Format left out: CamillaDSP picks the best one the card supports.
      playback: { type: 'Alsa', channels: 2, device: ctx.playbackDevice },
    },
    pipeline,
  };
  if (Object.keys(mixers).length > 0) config.mixers = mixers;
  if (Object.keys(filters).length > 0) config.filters = filters;
  return config;
}

export function serializeCamillaConfig(config: CamillaConfig): string {
  return `# Generated by Snapcast Manager. Edit this zone's DSP in the web UI: changes made here are overwritten.\n${JSON.stringify(config, null, 2)}\n`;
}
