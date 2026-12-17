import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocketServer, type AddressInfo } from 'ws';
import {
  sendCommand,
  CamillaError,
  CamillaUnavailableError,
  readLiveState,
  LevelStream,
} from './wsClient';

type Handler = (cmd: any) => unknown;

/** Fake CamillaDSP: answers each request with `{ [name]: handler(arg) }`. */
async function fakeCamilla(handlers: Record<string, Handler>): Promise<{ port: number; received: any[]; close: () => Promise<void> }> {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>(resolve => wss.once('listening', () => resolve()));
  const received: any[] = [];
  wss.on('connection', ws => {
    ws.on('message', raw => {
      const msg = JSON.parse(raw.toString());
      received.push(msg);
      const name = typeof msg === 'string' ? msg : Object.keys(msg)[0];
      const arg = typeof msg === 'string' ? undefined : msg[name];
      const handler = handlers[name];
      if (handler === undefined) return; // never answers: lets timeouts be tested
      ws.send(JSON.stringify({ [name]: handler(arg) }));
    });
  });
  return {
    port: (wss.address() as AddressInfo).port,
    received,
    close: () =>
      new Promise<void>(resolve => {
        for (const c of wss.clients) c.terminate();
        wss.close(() => resolve());
      }),
  };
}

test('sends a bare command and returns its value', async () => {
  const fake = await fakeCamilla({ GetVersion: () => ({ result: 'Ok', value: '4.1.3' }) });
  try {
    assert.equal(await sendCommand(fake.port, 'GetVersion'), '4.1.3');
    assert.deepEqual(fake.received, ['GetVersion']);
  } finally {
    await fake.close();
  }
});

test('sends a command with an argument', async () => {
  const fake = await fakeCamilla({ SetVolume: () => ({ result: 'Ok' }) });
  try {
    assert.equal(await sendCommand(fake.port, { SetVolume: -12.5 }), undefined);
    assert.deepEqual(fake.received, [{ SetVolume: -12.5 }]);
  } finally {
    await fake.close();
  }
});

test('a non-Ok result throws CamillaError with the message', async () => {
  const fake = await fakeCamilla({
    SetConfigJson: () => ({ result: { ConfigValidationError: 'bad filter' } }),
    Reload: () => ({ result: 'ShutdownInProgressError' }),
  });
  try {
    await assert.rejects(sendCommand(fake.port, { SetConfigJson: '{}' }), (err: any) => {
      assert.ok(err instanceof CamillaError);
      assert.match(err.message, /ConfigValidationError: bad filter/);
      return true;
    });
    await assert.rejects(sendCommand(fake.port, 'Reload'), /ShutdownInProgressError/);
  } finally {
    await fake.close();
  }
});

test('times out when CamillaDSP never answers', async () => {
  const fake = await fakeCamilla({});
  try {
    await assert.rejects(sendCommand(fake.port, 'GetState', 100), (err: any) => err instanceof CamillaUnavailableError);
  } finally {
    await fake.close();
  }
});

test('a closed port rejects with CamillaUnavailableError', async () => {
  const fake = await fakeCamilla({});
  const port = fake.port;
  await fake.close();
  await assert.rejects(sendCommand(port, 'GetState', 500), (err: any) => err instanceof CamillaUnavailableError);
});

test('readLiveState collects state, volume, mute, load and clipped samples', async () => {
  const fake = await fakeCamilla({
    GetState: () => ({ result: 'Ok', value: 'Running' }),
    GetVolume: () => ({ result: 'Ok', value: -10 }),
    GetMute: () => ({ result: 'Ok', value: false }),
    GetProcessingLoad: () => ({ result: 'Ok', value: 3.5 }),
    GetClippedSamples: () => ({ result: 'Ok', value: 0 }),
  });
  try {
    assert.deepEqual(await readLiveState(fake.port), {
      running: true,
      state: 'Running',
      volumeDb: -10,
      mute: false,
      processingLoad: 3.5,
      clippedSamples: 0,
    });
  } finally {
    await fake.close();
  }
});

test('readLiveState reports not running when nothing listens', async () => {
  const fake = await fakeCamilla({});
  const port = fake.port;
  await fake.close();
  assert.deepEqual(await readLiveState(port, 300), {
    running: false,
    state: null,
    volumeDb: null,
    mute: null,
    processingLoad: null,
    clippedSamples: null,
  });
});

test('LevelStream polls levels and state until stopped', async () => {
  const fake = await fakeCamilla({
    GetSignalLevels: () => ({
      result: 'Ok',
      value: { playback_peak: [-3, -4], playback_rms: [-12, -13], capture_peak: [-1, -2], capture_rms: [-10, -11] },
    }),
    GetState: () => ({ result: 'Ok', value: 'Running' }),
    GetVolume: () => ({ result: 'Ok', value: 0 }),
    GetMute: () => ({ result: 'Ok', value: false }),
    GetProcessingLoad: () => ({ result: 'Ok', value: 1 }),
    GetClippedSamples: () => ({ result: 'Ok', value: 0 }),
  });
  const stream = new LevelStream(fake.port, { levelsMs: 20, stateMs: 50 });
  const levels: any[] = [];
  const states: any[] = [];
  try {
    stream.start({ onLevels: l => levels.push(l), onState: s => states.push(s), onError: () => {} });
    await new Promise(r => setTimeout(r, 200));
    stream.stop();
    const seen = levels.length;
    assert.ok(seen >= 3, `got ${seen} level events`);
    assert.deepEqual(levels[0], { capturePeak: [-1, -2], captureRms: [-10, -11], playbackPeak: [-3, -4], playbackRms: [-12, -13] });
    assert.ok(states.length >= 1);
    assert.equal(states[0].state, 'Running');
    await new Promise(r => setTimeout(r, 100));
    assert.equal(levels.length, seen, 'no events after stop()');
  } finally {
    stream.stop();
    await fake.close();
  }
});

test('LevelStream reports errors when CamillaDSP is down and keeps trying', async () => {
  const fake = await fakeCamilla({});
  const port = fake.port;
  await fake.close();
  const stream = new LevelStream(port, { levelsMs: 20, stateMs: 50, retryMs: 30 });
  const errors: unknown[] = [];
  stream.start({ onLevels: () => {}, onState: () => {}, onError: e => errors.push(e) });
  await new Promise(r => setTimeout(r, 150));
  stream.stop();
  assert.ok(errors.length >= 2, `got ${errors.length} errors`);
});
