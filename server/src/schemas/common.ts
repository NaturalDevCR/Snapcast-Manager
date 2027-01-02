import { z } from 'zod';

/** Longest name accepted for a source or a zone. */
const NAME_MAX_LENGTH = 100;

/**
 * A name a person types. It is written into root-installed systemd units and
 * env files, where a line break would start a new directive, so control
 * characters are refused here.
 */
export function displayName(requiredMessage: string) {
  return z
    .string()
    .trim()
    .min(1, requiredMessage)
    .max(NAME_MAX_LENGTH, `name can have at most ${NAME_MAX_LENGTH} characters`)
    .refine(value => !/\p{Cc}/u.test(value), 'name cannot contain line breaks or control characters');
}
