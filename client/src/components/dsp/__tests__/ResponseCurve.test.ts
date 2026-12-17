import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import ResponseCurve from '../ResponseCurve.vue';
import type { EqBand } from '@shared/dsp';

const bands: EqBand[] = [
  { id: 'a', enabled: true, type: 'peaking', freq: 100, gain: -6, q: 2 },
  { id: 'b', enabled: false, type: 'highpass', freq: 40, gain: 0, q: 0.7 },
];
const points = [
  { f: 20, db: 0 },
  { f: 100, db: -6 },
  { f: 20000, db: 0 },
];

describe('ResponseCurve.vue', () => {
  it('draws the curve and one labelled, focusable handle per band', () => {
    const w = mount(ResponseCurve, { props: { points, bands } });
    expect(w.get('[data-testid="response-path"]').attributes('d')).toMatch(/^M34\.0,/);
    const h1 = w.get('[data-testid="band-handle-1"]');
    expect(h1.attributes('tabindex')).toBe('0');
    expect(h1.attributes('aria-label')).toBe('1: peaking 100 Hz, -6 dB, Q 2');
    expect(w.get('[data-testid="band-handle-2"]').classes()).toContain('opacity-40');
  });

  it('turns keys and wheel into band updates', async () => {
    const w = mount(ResponseCurve, { props: { points, bands } });
    const h1 = w.get('[data-testid="band-handle-1"]');
    await h1.trigger('keydown', { key: 'ArrowDown' });
    await h1.trigger('wheel', { deltaY: -100 });
    await h1.trigger('keydown', { key: 'x' });
    expect(w.emitted('update-band')).toEqual([
      ['a', { gain: -6.5 }],
      ['a', { q: 2.2 }],
    ]);
    expect(w.emitted('select')?.[0]).toEqual(['a']);
  });
});
