// Reads filter lists exported by REW ("Filter Settings file") and Equalizer
// APO config files, e.g.
//   Filter  1: ON  PK       Fc   63.0 Hz  Gain  -5.0 dB  Q  4.00
//   Preamp: -6.5 dB
// Header and note lines are skipped. A "Filter" line that cannot be used
// becomes a warning instead of failing the whole import.

import { randomUUID } from 'crypto';
import type { EqBand, EqBandType, RewImportResult } from '@shared/dsp';
import { DSP_MAX_EQ_BANDS } from './defaults';

const BUTTERWORTH_Q = 0.7071;
const NOTCH_DEFAULT_Q = 30;

const TYPES: Record<string, { type: EqBandType; needsGain: boolean; defaultQ?: number }> = {
  PK: { type: 'peaking', needsGain: true },
  PEQ: { type: 'peaking', needsGain: true },
  LS: { type: 'lowshelf', needsGain: true, defaultQ: BUTTERWORTH_Q },
  LSC: { type: 'lowshelf', needsGain: true, defaultQ: BUTTERWORTH_Q },
  HS: { type: 'highshelf', needsGain: true, defaultQ: BUTTERWORTH_Q },
  HSC: { type: 'highshelf', needsGain: true, defaultQ: BUTTERWORTH_Q },
  LP: { type: 'lowpass', needsGain: false, defaultQ: BUTTERWORTH_Q },
  LPQ: { type: 'lowpass', needsGain: false, defaultQ: BUTTERWORTH_Q },
  HP: { type: 'highpass', needsGain: false, defaultQ: BUTTERWORTH_Q },
  HPQ: { type: 'highpass', needsGain: false, defaultQ: BUTTERWORTH_Q },
  NO: { type: 'notch', needsGain: false, defaultQ: NOTCH_DEFAULT_Q },
};

const NUMBER = '(-?\\d+(?:[.,]\\d+)?)';

function num(text: string): number {
  return parseFloat(text.replace(',', '.'));
}

/** Bandwidth in octaves to Q. */
function qFromOctaves(n: number): number {
  const p = Math.pow(2, n);
  return Math.sqrt(p) / (p - 1);
}

function parseFilterLine(line: string): { band?: Omit<EqBand, 'id'>; skip?: boolean; error?: string } {
  const head = /^Filter\s*(\d*)\s*:\s*(ON|OFF)\s+(\S+)/i.exec(line);
  if (!head) return { error: 'not a filter line' };
  const code = head[3].toUpperCase();
  if (code === 'NONE') return { skip: true };
  const spec = TYPES[code];
  if (!spec) return { error: `filter type "${head[3]}" is not supported` };

  const fc = new RegExp(`Fc\\s+${NUMBER}\\s*(k?Hz)`, 'i').exec(line);
  if (!fc) return { error: 'no frequency (Fc)' };
  const freq = num(fc[1]) * (fc[2].toLowerCase() === 'khz' ? 1000 : 1);

  let gain = 0;
  if (spec.needsGain) {
    const g = new RegExp(`Gain\\s+${NUMBER}\\s*dB`, 'i').exec(line);
    if (!g) return { error: 'no gain' };
    gain = num(g[1]);
  }

  let q: number | undefined;
  const qMatch = new RegExp(`\\bQ\\s+${NUMBER}`, 'i').exec(line);
  const bwMatch = new RegExp(`BW\\s+Oct\\s+${NUMBER}`, 'i').exec(line);
  if (qMatch) q = num(qMatch[1]);
  else if (bwMatch) q = qFromOctaves(num(bwMatch[1]));
  else q = spec.defaultQ;
  if (q === undefined) return { error: 'no Q or bandwidth' };

  return {
    band: { enabled: head[2].toUpperCase() === 'ON', type: spec.type, freq, gain, q },
  };
}

export function parseRewFilters(text: string): RewImportResult {
  const bands: EqBand[] = [];
  const warnings: string[] = [];
  let preampDb: number | undefined;
  let dropped = 0;

  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;

    const preamp = new RegExp(`^Preamp\\s*:\\s*${NUMBER}\\s*dB`, 'i').exec(line);
    if (preamp) {
      preampDb = num(preamp[1]);
      continue;
    }
    // "Filter Settings file" (REW's header) has no colon after the number.
    if (!/^Filter\s*\d*\s*:/i.test(line)) continue;

    const parsed = parseFilterLine(line);
    if (parsed.skip) continue;
    if (parsed.error || !parsed.band) {
      const label = /^Filter\s*\d*/i.exec(line)?.[0].replace(/\s+/g, ' ') ?? 'Filter';
      warnings.push(`${label}: ${parsed.error ?? 'could not be read'}`);
      continue;
    }
    if (bands.length >= DSP_MAX_EQ_BANDS) {
      dropped++;
      continue;
    }
    bands.push({ id: randomUUID(), ...parsed.band });
  }

  if (dropped > 0) {
    warnings.push(`Only ${DSP_MAX_EQ_BANDS} bands are supported: ${dropped} more were left out`);
  }

  const result: RewImportResult = { bands, warnings };
  if (preampDb !== undefined) result.preampDb = preampDb;
  return result;
}
