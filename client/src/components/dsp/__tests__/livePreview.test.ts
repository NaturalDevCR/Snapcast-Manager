import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DspSettings } from '@shared/dsp';
import { createLivePreview } from '../livePreview';

const draft = (preampDb: number) => ({ preampDb }) as DspSettings;

/** A sender whose requests finish only when told to. */
function manualSender() {
  const sent: { gain: number; ok: () => void; fail: (e: Error) => void }[] = [];
  const send = (s: DspSettings) =>
    new Promise<void>((ok, fail) => {
      sent.push({ gain: s.preampDb, ok, fail });
    });
  return { sent, send };
}

describe('createLivePreview', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it('sends the first change at once, then only the newest of those made meanwhile', async () => {
    const { sent, send } = manualSender();
    const p = createLivePreview(send, () => {});
    for (let g = 1; g <= 10; g++) p.push(draft(g));
    expect(sent.map(s => s.gain)).toEqual([1]);
    sent[0].ok();
    await vi.advanceTimersByTimeAsync(100);
    expect(sent.map(s => s.gain)).toEqual([1, 10]);
    expect(p.isPlaying(draft(10))).toBe(false);
    sent[1].ok();
    await vi.advanceTimersByTimeAsync(100);
    expect(p.isPlaying(draft(10))).toBe(true);
    expect(sent).toHaveLength(2);
  });

  it('does not resend what already plays, unless that is unknown after an error', async () => {
    const { sent, send } = manualSender();
    const results: unknown[] = [];
    const p = createLivePreview(send, e => results.push(e));
    p.setPlaying(draft(1));
    p.push(draft(1));
    expect(sent).toHaveLength(0);

    p.push(draft(2));
    const err = new Error('down');
    sent[0].fail(err);
    await vi.advanceTimersByTimeAsync(100);
    expect(results).toEqual([null, err]);
    p.push(draft(1));
    expect(sent.map(s => s.gain)).toEqual([2, 1]);
  });

  it('settle drops the waiting change and waits for the one in flight', async () => {
    const { sent, send } = manualSender();
    const p = createLivePreview(send, () => {});
    p.push(draft(1));
    p.push(draft(2));
    let settled = false;
    void p.settle().then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(100);
    expect(settled).toBe(false);
    sent[0].ok();
    await vi.advanceTimersByTimeAsync(100);
    expect(settled).toBe(true);
    expect(sent.map(s => s.gain)).toEqual([1]);
  });
});
