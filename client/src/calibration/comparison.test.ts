import { describe, it, expect } from 'vitest';
import { compareTakes, type Verification } from './comparison';
import { frequencies } from './response';

const flat = (db: number) => frequencies.map(() => db);
const take = (db: number, solo = db) => ({ combined: flat(db), individual: { main: flat(solo) } });
function setup(): Verification {
  return {
    before: { m1: take(-10), m2: take(0) },
    centers: [],
    ranges: { '': frequencies.map((f) => f >= 64), main: frequencies.map(() => true) },
  };
}
describe('Measured verification', () => {
  it('pairs by seat, keeps the original reference and excludes unmatched positions', () => {
    const r = compareTakes(setup(), { m1: take(-14), m3: take(20) })!;
    expect(r.count).toBe(1);
    expect(r.before[0]).toBeCloseTo(0);
    expect(r.after[0]).toBeCloseTo(-4);
    expect(r.change).toBeCloseTo(0);
    expect(compareTakes(setup(), { m3: take(10) })).toBeNull();
  });
  it('averages power and can isolate one zone at one position', () => {
    const after = { m1: take(0, -3), m2: take(0) };
    expect(compareTakes(setup(), after)!.after[0]).toBeCloseTo(-10 * Math.log10(0.55));
    expect(compareTakes(setup(), after, 'm1', 'main')!.after[0]).toBeCloseTo(7);
    expect(compareTakes(setup(), after, 'm1', 'missing')).toBeNull();
  });
  it('reports less variation as positive and more variation as negative inside the passband', () => {
    const v = setup();
    v.before.m1!.combined[30] = -3;
    const a = take(-10);
    a.combined[0] = 40;
    a.combined[30] = -8;
    expect(compareTakes(v, { m1: a })!.change).toBeCloseTo(5);
    a.combined[30] = 0;
    expect(compareTakes(v, { m1: a })!.change).toBeCloseTo(-3);
  });
  it('uses one octave per crossover and weights seat gains equally', () => {
    const v = setup();
    v.centers = [64, 160];
    const after = { m1: take(-4), m2: take(-2) };
    after.m1.combined[0] = 40;
    expect(compareTakes(v, after)!.change).toBeCloseTo(2);
    expect(compareTakes(v, after, 'm2')!.change).toBeCloseTo(-2);
    expect(compareTakes(v, after)!.mask).toEqual(
      frequencies.map(
        (f) => Math.abs(Math.log2(f / 64)) <= 0.5 || Math.abs(Math.log2(f / 160)) <= 0.5,
      ),
    );
  });
});
