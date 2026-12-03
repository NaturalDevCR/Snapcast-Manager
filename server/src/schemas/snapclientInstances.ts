// Task 23: Zod request schemas for routes/snapclientInstances.ts, migrated
// from that file's pre-existing inline `if (!x) return res.status(400)...`
// checks. See schemas/pipeSources.ts's header comment for the placement
// rationale (server/src/schemas/) and preservation policy -- the same
// applies here.
//
// Scope note: only the three endpoints that had a pre-existing inline
// check are migrated (create instance, set ALSA volume, control-by-action)
// -- PUT /:id (update) had NO validation at all before this task (the raw
// body went straight to snapclientInstanceService.updateInstance()) and is
// intentionally left unvalidated here too, matching this task's policy of
// migrating existing checks rather than inventing new ones on an
// unrelated endpoint (see task-23-report.md). Its client store method
// still adopts the shared `UpdateSnapclientInstanceInput` type for
// compile-time typing.
import { z } from 'zod';
import type {
  ControlSnapclientInstanceParams,
  CreateSnapclientInstanceInput,
  TestOutputToneInput,
} from '@shared/snapclientInstances';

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
    name: z.string().min(1, 'name and an output are required'),
    host: z.string().optional(),
    port: z.number().optional(),
    soundcard: z.string().min(1).optional(),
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
