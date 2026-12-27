import type { Take } from './measure';
import { averageResponse, frequencies } from './response';

export interface Verification {
  before: Record<string, Take>;
  centers: number[];
  ranges: Record<string, boolean[]>;
}

export function compareTakes(
  verification: Verification,
  after: Record<string, Take>,
  seat = '',
  zone = '',
) {
  const { before, centers, ranges } = verification;
  const curve = (take: Take) => (zone ? take.individual[zone] : take.combined);
  const pairs = Object.entries(before).flatMap(([id, take]) => {
    if (seat && seat !== id) return [];
    const a = curve(take);
    const b = after[id] && curve(after[id]);
    return a && b ? [{ a, b }] : [];
  });
  if (!pairs.length) return null;
  const mask = centers.length
    ? frequencies.map((f) => centers.some((center) => Math.abs(Math.log2(f / center)) <= 0.5))
    : ranges[zone]!;
  const included = (_: number, i: number) => mask[i];
  const band = frequencies.filter(included);
  if (!band.length) return null;
  const a = averageResponse(pairs.map((p) => p.a));
  const b = averageResponse(pairs.map((p) => p.b));
  // The same reference preserves real level changes across the two sweeps.
  const reference = a.filter(included).sort((x, y) => x - y)[Math.floor(band.length / 2)]!;
  const relative = (values: number[]) => values.map((v) => v - reference);
  const spread = (values: number[]) => {
    const bins = values.filter(included);
    return Math.max(...bins) - Math.min(...bins);
  };
  const power = (values: number[]) =>
    values.filter(included).reduce((s, v) => s + 10 ** (v / 10), 0);
  // Match the alignment proposal's equal weighting of each listening position.
  const gain =
    pairs.reduce((s, p) => s + 10 * Math.log10(power(p.b) / power(p.a)), 0) / pairs.length;
  return {
    count: pairs.length,
    before: relative(a),
    after: relative(b),
    mask,
    initialSpread: spread(a),
    finalSpread: spread(b),
    change: centers.length ? gain : spread(a) - spread(b),
  };
}
