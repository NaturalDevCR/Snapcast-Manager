// Zod schema for PUT /api/alsa-mixer/cards/:cardId/controls. Exactly one
// change per request; the service then checks it against what the card
// lists right now (services/alsaMixer.ts).
import { z } from 'zod';
import type { MixerChange } from '@shared/alsaMixer';

const percent = z.number().int().min(0).max(100);
const target = { name: z.string().min(1), index: z.number().int().min(0) };

export const mixerChangeBodySchema: z.ZodType<MixerChange> = z.union([
  z.object({ ...target, percent }).strict(),
  z.object({ ...target, percents: z.array(percent).min(1) }).strict(),
  z.object({ ...target, on: z.boolean() }).strict(),
  z.object({ ...target, item: z.string().min(1) }).strict(),
]);
