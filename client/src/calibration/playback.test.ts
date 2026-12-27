import { describe, expect, it, vi, afterEach } from 'vitest';
import {
  approvedSweep,
  playThroughServer,
  PLAYBACK_SESSION_MS,
  type PlayRequest,
} from './playback';
import { sweepRequest } from './measure';
import { fetchApi } from '../utils/api';

vi.mock('../utils/api', () => ({ fetchApi: vi.fn() }));
const grant = new Set(['main', 'bass#2']);
const sweep: PlayRequest = {
  action: 'sweep',
  clients: ['main', 'bass#2'],
  timed: true,
  solo: 'bass#2',
};

afterEach(() => {
  vi.resetAllMocks();
  vi.useRealTimers();
});

describe('Playback through an authorized Snapserver Manager', () => {
  it('maps client-only and linked zones to physical Snapclient IDs without local DSP references', () => {
    const peers = new Map([
      ['local-id', 'main'],
      ['peer-id', 'bass#2'],
    ]);
    const r = sweepRequest([...peers.keys()], peers, 'peer-id');
    const request = {
      ...sweep,
      clients: r.remote!,
      solo: r.remoteSolo,
      zones: ['injected'],
      path: '/ignored',
    };
    expect(approvedSweep(request, grant)).toEqual({
      zones: [],
      remote: ['main', 'bass#2'],
      remoteSolo: 'bass#2',
      timed: true,
    });
  });
  it('rejects unknown, repeated or missing IDs, wrong actions and isolation outside the request', () => {
    for (const invalid of [
      { clients: [] },
      { clients: ['unknown'] },
      { clients: ['main', 'main'] },
      { clients: ['main'] },
      { action: 'apply' },
      { timed: 'yes' },
    ])
      expect(() => approvedSweep({ ...sweep, ...invalid } as PlayRequest, grant)).toThrow(
        'unauthorizedZone',
      );
  });
  function setup() {
    const channel = {} as MessagePort;
    const leave = vi.fn();
    const cancel = playThroughServer(channel, [...grant], vi.fn(), leave);
    const reply = { postMessage: vi.fn(), close: vi.fn() } as unknown as MessagePort;
    const send = (data: PlayRequest) =>
      channel.onmessage!.call(channel, { data, ports: [reply] } as unknown as MessageEvent);
    return { cancel, reply, send, leave };
  }
  it('sends only an approved sweep, forwards its reference and refuses expired grants', async () => {
    vi.useFakeTimers();
    const { send, reply, leave } = setup();
    const answer = { reference: 'abc', sampleRate: 48000 };
    vi.mocked(fetchApi).mockResolvedValue(answer);
    await send({ ...sweep, clients: ['other'] });
    expect(fetchApi).not.toHaveBeenCalled();
    await send(sweep);
    expect(fetchApi).toHaveBeenCalledWith(
      '/dsp/calibration/sweep',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify(approvedSweep(sweep, grant)),
      }),
    );
    expect(reply.postMessage).toHaveBeenCalledWith(answer);
    vi.advanceTimersByTime(PLAYBACK_SESSION_MS);
    await send(sweep);
    expect(leave).toHaveBeenCalledOnce();
    expect(fetchApi).toHaveBeenCalledTimes(1);
  });
  for (const source of ['stop', 'disconnect'])
    it('aborts in-flight playback on ' + source, async () => {
      const { cancel, send, reply } = setup();
      vi.mocked(fetchApi).mockImplementation(
        (_path, options) =>
          new Promise((_, reject) =>
            options!.signal!.addEventListener('abort', () => reject(Error('aborted'))),
          ),
      );
      const result = send(sweep);
      if (source === 'stop')
        reply.onmessage?.call(reply, new MessageEvent('message', { data: 'cancel' }));
      else cancel();
      await result;
      expect(vi.mocked(fetchApi).mock.calls[0]![1]!.signal!.aborted).toBe(true);
      expect(reply.close).toHaveBeenCalled();
      expect(reply.postMessage).not.toHaveBeenCalled();
    });
});
