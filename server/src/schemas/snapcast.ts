import { z } from 'zod';

/** Snapserver then clamps to -10000 and its own buffer (1000 by default), and answers with what it kept. */
const LATENCY_LIMIT_MS = 10_000;

export const groupStreamSchema = z.object({ stream_id: z.string() });
export const groupMuteSchema = z.object({ muted: z.boolean() });
export const nameSchema = z.object({ name: z.string().trim().max(200) });
export const clientVolumeSchema = z.object({
  volume: z.object({
    percent: z.coerce.number().min(0).max(100).transform(Math.round),
    muted: z.boolean(),
  }),
});
export const clientLatencySchema = z.object({
  latency: z.number().int('latency must be whole milliseconds').min(-LATENCY_LIMIT_MS).max(LATENCY_LIMIT_MS),
});
/** `null` gives the client a group of its own. */
export const clientGroupSchema = z.object({ group_id: z.string().min(1).nullable() });
