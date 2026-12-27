import { describe, expect, it } from 'vitest';
import { analyze, frequencies, propose } from './response';

const reference = Float32Array.from({ length: 192000 }, (_, i) => {
  const t = i / 48000,
    k = Math.log(18) / 4;
  return 0.03 * Math.sin((2 * Math.PI * 25 * Math.expm1(k * t)) / k);
});
function capture() {
  const mic = new Float32Array(7 * 48000);
  mic.set(reference, 60143);
  return mic;
}
describe('Room correction', () => {
  it('rejects a missing sweep, clipping, and high background noise', () => {
    expect(() => analyze(new Float32Array(300000), reference)).toThrow('silent');
    const mic = capture();
    mic[120000] = 1;
    expect(() => analyze(mic, reference)).toThrow('clipped');
    const noisy = capture();
    noisy.fill(0.1, 0, 57000);
    expect(() => analyze(noisy, reference)).toThrow('noise');
  });
  it('does not propose any cuts for a flat response with gain, delay and polarity inversion', () => {
    const curve = analyze(
      capture().map((v) => -2 * v),
      reference,
    );
    expect(curve.every((v) => Math.abs(v - 6.02) < 0.01)).toBe(true);
    expect(propose([curve])?.bands).toEqual([]);
  });
  it('detects a synthetic 100 Hz resonance and proposes a bounded common cut across positions', () => {
    const mic = capture();
    // Approximate the response of a resonant room by filtering the entire recording.
    let prev = 0,
      older = 0;
    const pole = 0.998;
    for (let i = 0; i < mic.length; i++) {
      const next =
        mic[i]! + 2 * pole * Math.cos((2 * Math.PI * 100) / 48000) * prev - pole * pole * older;
      mic[i] = mic[i]! + 0.004 * (next - older);
      older = prev;
      prev = next;
    }
    const curve = analyze(mic, reference);
    const result = propose([curve, frequencies.map(() => 0)])!;
    expect(result.bands.length).toBeGreaterThan(0);
    expect(Math.abs(result.bands[0]!.freq - 100)).toBeLessThan(6);
    expect(result.bands.every((b) => b.gain < 0 && b.gain >= -6)).toBe(true);
    expect(Math.max(...result.predicted)).toBeLessThan(Math.max(...result.measured));
  });
});

it('uses the combined measurement to gate independent cuts for different speaker zones', () => {
  const peak = (hz: number) => frequencies.map((f) => 9 * Math.exp(-60 * Math.log2(f / hz) ** 2));
  const north = peak(96);
  const south = peak(161);
  const together = north.map((v, i) => v + south[i]!);
  expect(propose([north], together)?.bands.map((b) => b.freq)).toEqual([96]);
  expect(propose([south], together)?.bands.map((b) => b.freq)).toEqual([161]);
  expect(propose([north], south)?.bands).toEqual([]);
});
