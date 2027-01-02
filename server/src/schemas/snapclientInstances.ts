// Task 23: Zod request schemas for routes/snapclientInstances.ts, migrated
// from that file's pre-existing inline `if (!x) return res.status(400)...`
// checks. See schemas/pipeSources.ts's header comment for the placement
// rationale (server/src/schemas/) and preservation policy -- the same
// applies here.
import { z } from 'zod';
import { displayName } from './common';
import type {
  ControlSnapclientInstanceParams,
  CreateSnapclientInstanceInput,
  TestOutputToneInput,
} from '@shared/snapclientInstances';

/** An ALSA device name. It goes unquoted into SNAPCLIENT_OPTS. */
const soundcardSchema = z
  .string()
  .regex(/^[^\s\p{C}"'\\$`]+$/u, 'soundcard cannot contain spaces, quotes, $ or backslashes');

const portSchema = z.number().int().min(1, 'port must be 1-65535').max(65535, 'port must be 1-65535');

const outputModeSchema = z.enum(['stereo', 'mono', 'balanced']);

// ---- POST /api/snapclient-instances ----
//
// An output is either a physical port (outputPath + outputDev; the UI's
// only option, see docs/superpowers/specs/2026-12-02-physical-output-paths-design.md)
// or a legacy ALSA name (`soundcard`), still accepted for API clients.
// Port validation, the tone confirmation and "in use" checks happen in
// the service (OutputSelectionError -> 400). host/port defaults are
// unchanged: an explicit falsy port, e.g. 0, also falls back.
export const createSnapclientInstanceBodySchema = z
  .object({
    name: displayName('name and an output are required'),
    host: z.string().optional(),
    port: z.union([z.literal(0), portSchema]).optional(),
    soundcard: soundcardSchema.optional(),
    outputPath: z.string().min(1).optional(),
    outputDev: z.number().int().min(0).optional(),
    confirmedTone: z.boolean().optional(),
    hostId: z.string().optional(),
    notes: z.string().max(500).optional(),
    outputMode: outputModeSchema.optional(),
  })
  .refine(raw => (raw.outputPath !== undefined ? raw.outputDev !== undefined : raw.soundcard !== undefined), {
    message: 'name and an output are required',
  })
  .transform(
    (raw): CreateSnapclientInstanceInput => ({
      name: raw.name,
      host: raw.host || '127.0.0.1',
      port: raw.port || 1704,
      soundcard: raw.soundcard,
      outputPath: raw.outputPath,
      outputDev: raw.outputDev,
      confirmedTone: raw.confirmedTone,
      hostId: raw.hostId,
      notes: raw.notes,
      outputMode: raw.outputMode,
    })
  );

// ---- PUT /api/snapclient-instances/:id ----
//
// Only the fields the service does not check itself. A client may send back
// a whole instance from GET, so unknown keys and nulls pass through.
export const updateSnapclientInstanceBodySchema = z.looseObject({
  name: displayName('name is required').nullish(),
  port: portSchema.nullish(),
  soundcard: soundcardSchema.nullish(),
});

// ---- POST /api/snapclient-instances/outputs/tone ----
export const testOutputToneBodySchema: z.ZodSchema<TestOutputToneInput> = z.object({
  outputPath: z.string().min(1),
  outputDev: z.number().int().min(0),
  outputMode: outputModeSchema.optional(),
});

// ---- POST /api/snapclient-instances/:id/:action ----
//
// `action` arrives as a URL param, not a body field -- this schema
// validates the WHOLE params object (both `id` and `action`) because the
// validate() middleware overwrites `req.params` with the parsed result;
// omitting `id` here would silently drop it from `req.params` downstream.
export const controlSnapclientInstanceParamsSchema: z.ZodSchema<ControlSnapclientInstanceParams> = z.object({
  id: z.string(),
  action: z.enum(['start', 'stop', 'restart', 'enable', 'disable'], {
    message: 'Invalid action',
  }),
});
