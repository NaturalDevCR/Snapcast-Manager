// Zod request schemas for routes/dsp.ts. The bounds here are the ones the
// spec gives for DspSettings; they keep generated configs inside what
// CamillaDSP accepts and what makes sense for a home audio zone.

import { z } from 'zod';
import type { DspSettings } from '@shared/dsp';
import { DSP_MAX_EQ_BANDS, DSP_MAX_SUBDEVICES } from './defaults';

const finite = () => z.number().finite();
const freq = finite().min(10).max(24000);

const bandSchema = z.object({
  id: z.string().min(1).max(64),
  enabled: z.boolean(),
  type: z.enum(['peaking', 'lowshelf', 'highshelf', 'lowpass', 'highpass', 'notch', 'allpass']),
  freq,
  gain: finite().min(-24).max(24),
  q: finite().min(0.1).max(20),
});

const crossoverSideSchema = z.object({
  enabled: z.boolean(),
  freq,
  order: z.union([z.literal(2), z.literal(4), z.literal(8)]),
});

const channelSchema = z.object({
  trimDb: finite().min(-40).max(12),
  delayMs: finite().min(0).max(500),
  invert: z.boolean(),
  mute: z.boolean(),
});

const soundShape = {
  channelMode: z.enum(['stereo', 'mono', 'left', 'right', 'swap']),
  preampMode: z.enum(['auto', 'manual']),
  preampDb: finite().min(-40).max(12),
  eq: z.array(bandSchema).max(DSP_MAX_EQ_BANDS),
  crossover: z.object({ highpass: crossoverSideSchema, lowpass: crossoverSideSchema }),
  channels: z.tuple([channelSchema, channelSchema]),
  limiter: z.object({
    enabled: z.boolean(),
    clipLimitDb: finite().min(-20).max(0),
    softClip: z.boolean(),
  }),
};

export const presetSettingsSchema = z.object(soundShape);

export const dspSettingsSchema: z.ZodType<DspSettings> = z
  .object({
    ...soundShape,
    samplerate: z.union([z.literal(44100), z.literal(48000), z.literal(96000)]),
    chunksize: z.union([z.literal(512), z.literal(1024), z.literal(2048)]),
    latencyOffsetMs: finite().min(-100).max(500),
  })
  .superRefine((s, ctx) => {
    const nyquist = s.samplerate / 2;
    s.eq.forEach((b, i) => {
      if (b.freq >= nyquist) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['eq', i, 'freq'], message: `Must be below ${nyquist} Hz` });
      }
    });
    for (const side of ['highpass', 'lowpass'] as const) {
      if (s.crossover[side].freq >= nyquist) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['crossover', side, 'freq'],
          message: `Must be below ${nyquist} Hz`,
        });
      }
    }
  });

export const updateDspBodySchema = z.object({
  enabled: z.boolean(),
  settings: dspSettingsSchema,
});

export const responseBodySchema = z.object({ settings: dspSettingsSchema });

/** Accepts full DspSettings too: the hardware fields are dropped. */
export const presetBodySchema = z.object({
  name: z.string().trim().min(1, 'Name is required').max(80),
  settings: presetSettingsSchema,
});

export const volumeBodySchema = z.object({ db: finite().min(-60).max(12) });

export const muteBodySchema = z.object({ mute: z.boolean() });

export const rewImportBodySchema = z.object({ text: z.string().max(64 * 1024) });

export const dspActionParamsSchema = z.object({
  id: z.string(),
  action: z.enum(['start', 'stop', 'restart'], { message: 'Invalid action' }),
});

const zoneId = z.string().min(1).max(128);

const clientId = z.string().min(1).max(256);
export const sweepSchema = z.object({
  zones: z.array(zoneId).max(DSP_MAX_SUBDEVICES),
  solo: zoneId.optional(),
  remote: z.array(clientId).max(DSP_MAX_SUBDEVICES).default([]),
  remoteSolo: clientId.optional(),
  timed: z.boolean().optional(),
}).refine(({ zones, solo, remote, remoteSolo }) =>
  zones.length + remote.length > 0 &&
  new Set(zones).size === zones.length && new Set(remote).size === remote.length &&
  (!solo || zones.includes(solo)) && (!remoteSolo || remote.includes(remoteSolo)) &&
  !(solo && remoteSolo));

export const calibrationSchema = z.object({
  zones: z.array(z.object({
    id: zoneId,
    before: dspSettingsSchema,
    alignment: z.object({
      delayMs: finite().min(0).max(40),
      flip: z.boolean(),
      allpass: z.object({
        id: z.string().min(1).max(64),
        freq: finite().min(32).max(325),
        q: finite().min(0.4).max(2),
      }).optional(),
    }).optional(),
    bands: z.array(bandSchema.extend({
      type: z.literal('peaking'),
      enabled: z.literal(true),
      gain: finite().min(-6).lt(0),
      freq: finite().min(32).max(325),
    })).max(5),
  })).min(1).max(DSP_MAX_SUBDEVICES),
}).refine(({ zones }) => new Set(zones.map(z => z.id)).size === zones.length);

export type CalibrationChange = z.infer<typeof calibrationSchema>['zones'][number];
