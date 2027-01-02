// Minimal client for CamillaDSP's WebSocket API.
//
// Protocol: a command without argument is a JSON string ("GetVersion"), one
// with an argument is a one-key object ({"SetVolume": -10}). The reply is
// {"<Command>": {"result": "Ok", "value": ...}}; any other `result` is an
// error, either a bare name ("InvalidValueError") or {"<Name>": "message"}.
//
// Every DSP listens on 127.0.0.1 only (see services/dsp.ts's unit), so this
// client never connects anywhere else.

import WebSocket from 'ws';
import type { DspLevels, DspLiveState } from '@shared/dsp';

const HOST = '127.0.0.1';
const DEFAULT_TIMEOUT_MS = 2000;

export type CamillaCommand = string | Record<string, unknown>;

/** CamillaDSP answered, but with an error result. */
export class CamillaError extends Error {
  constructor(
    readonly command: string,
    readonly result: unknown,
  ) {
    super(`${command} failed: ${describeResult(result)}`);
    this.name = 'CamillaError';
  }
}

/** CamillaDSP could not be reached, or did not answer in time. */
export class CamillaUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CamillaUnavailableError';
  }
}

function describeResult(result: unknown): string {
  if (typeof result === 'string') return result;
  if (result && typeof result === 'object') {
    return Object.entries(result)
      .map(([k, v]) => `${k}: ${String(v)}`)
      .join(', ');
  }
  return String(result);
}

function commandName(command: CamillaCommand): string {
  return typeof command === 'string' ? command : Object.keys(command)[0];
}

/** One open connection; commands are sent one at a time. */
export class CamillaConnection {
  private pending: { name: string; resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout } | null =
    null;

  private constructor(private readonly ws: WebSocket) {
    ws.on('message', raw => this.onMessage(raw.toString()));
    ws.on('close', () => this.failPending(new CamillaUnavailableError('Connection to CamillaDSP closed')));
    ws.on('error', err => this.failPending(new CamillaUnavailableError(`CamillaDSP connection error: ${err.message}`)));
  }

  static open(port: number, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<CamillaConnection> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://${HOST}:${port}`);
      const timer = setTimeout(() => {
        ws.terminate();
        reject(new CamillaUnavailableError(`CamillaDSP on port ${port} did not accept a connection in time`));
      }, timeoutMs);
      ws.once('open', () => {
        clearTimeout(timer);
        resolve(new CamillaConnection(ws));
      });
      ws.once('error', err => {
        clearTimeout(timer);
        reject(new CamillaUnavailableError(`CamillaDSP on port ${port} is not reachable: ${err.message}`));
      });
    });
  }

  send<T = unknown>(command: CamillaCommand, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<T> {
    if (this.pending) return Promise.reject(new Error('A CamillaDSP command is already in flight'));
    if (this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new CamillaUnavailableError('Connection to CamillaDSP is not open'));
    }
    const name = commandName(command);
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.failPending(new CamillaUnavailableError(`CamillaDSP did not answer ${name} in time`));
      }, timeoutMs);
      this.pending = { name, resolve: resolve as (v: unknown) => void, reject, timer };
      this.ws.send(JSON.stringify(command));
    });
  }

  close(): void {
    this.failPending(new CamillaUnavailableError('Connection closed'));
    this.ws.removeAllListeners('message');
    this.ws.on('error', () => {});
    this.ws.terminate();
  }

  private onMessage(text: string): void {
    const pending = this.pending;
    if (!pending) return;
    let reply: Record<string, { result?: unknown; value?: unknown }>;
    try {
      reply = JSON.parse(text);
    } catch {
      return;
    }
    const body = reply?.[pending.name];
    if (!body) return; // not the answer to our command
    this.pending = null;
    clearTimeout(pending.timer);
    if (body.result === 'Ok') pending.resolve(body.value);
    else pending.reject(new CamillaError(pending.name, body.result));
  }

  private failPending(err: Error): void {
    const pending = this.pending;
    if (!pending) return;
    this.pending = null;
    clearTimeout(pending.timer);
    pending.reject(err);
  }
}

/** Opens a connection, sends one command, closes. */
export async function sendCommand<T = unknown>(
  port: number,
  command: CamillaCommand,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<T> {
  const conn = await CamillaConnection.open(port, timeoutMs);
  try {
    return await conn.send<T>(command, timeoutMs);
  } finally {
    conn.close();
  }
}

const NOT_RUNNING: DspLiveState = {
  running: false,
  state: null,
  volumeDb: null,
  mute: null,
  processingLoad: null,
  clippedSamples: null,
};

async function liveStateOver(conn: CamillaConnection, timeoutMs: number): Promise<DspLiveState> {
  const ask = async <T>(cmd: string): Promise<T | null> => {
    try {
      return await conn.send<T>(cmd, timeoutMs);
    } catch (err) {
      if (err instanceof CamillaUnavailableError) throw err;
      return null;
    }
  };
  return {
    running: true,
    state: await ask<string>('GetState'),
    volumeDb: await ask<number>('GetVolume'),
    mute: await ask<boolean>('GetMute'),
    processingLoad: await ask<number>('GetProcessingLoad'),
    clippedSamples: await ask<number>('GetClippedSamples'),
  };
}

/** Snapshot of a DSP's runtime state; `running: false` when it cannot be reached. */
export async function readLiveState(port: number, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<DspLiveState> {
  let conn: CamillaConnection;
  try {
    conn = await CamillaConnection.open(port, timeoutMs);
  } catch {
    return { ...NOT_RUNNING };
  }
  try {
    return await liveStateOver(conn, timeoutMs);
  } catch {
    return { ...NOT_RUNNING };
  } finally {
    conn.close();
  }
}

interface RawLevels {
  playback_peak?: number[];
  playback_rms?: number[];
  capture_peak?: number[];
  capture_rms?: number[];
}

function toLevels(raw: RawLevels): DspLevels {
  return {
    capturePeak: raw.capture_peak ?? [],
    captureRms: raw.capture_rms ?? [],
    playbackPeak: raw.playback_peak ?? [],
    playbackRms: raw.playback_rms ?? [],
  };
}

export interface LevelStreamHandlers {
  onLevels: (levels: DspLevels) => void;
  onState: (state: DspLiveState) => void;
  onError: (err: Error) => void;
}

export interface LevelStreamOptions {
  levelsMs?: number;
  stateMs?: number;
  retryMs?: number;
}

/**
 * Keeps one connection open and polls GetSignalLevels (and, less often, the
 * live state) for the editor's meters. Reconnects after errors until stop().
 */
export class LevelStream {
  private stopped = true;
  private conn: CamillaConnection | null = null;
  private timer: NodeJS.Timeout | null = null;
  private readonly levelsMs: number;
  private readonly stateMs: number;
  private readonly retryMs: number;

  constructor(
    private readonly port: number,
    opts: LevelStreamOptions = {},
  ) {
    this.levelsMs = opts.levelsMs ?? 200;
    this.stateMs = opts.stateMs ?? 1000;
    this.retryMs = opts.retryMs ?? 2000;
  }

  start(handlers: LevelStreamHandlers): void {
    if (!this.stopped) return;
    this.stopped = false;
    void this.run(handlers);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.conn?.close();
    this.conn = null;
  }

  private sleep(ms: number): Promise<void> {
    return new Promise(resolve => {
      this.timer = setTimeout(resolve, ms);
    });
  }

  private async run(handlers: LevelStreamHandlers): Promise<void> {
    while (!this.stopped) {
      try {
        const conn = await CamillaConnection.open(this.port);
        if (this.stopped) {
          // stop() ran while this was opening and had nothing to close yet.
          conn.close();
          break;
        }
        this.conn = conn;
        let lastState = 0;
        while (!this.stopped) {
          const raw = await this.conn.send<RawLevels>('GetSignalLevels');
          if (this.stopped) break;
          handlers.onLevels(toLevels(raw ?? {}));
          if (Date.now() - lastState >= this.stateMs) {
            lastState = Date.now();
            const state = await liveStateOver(this.conn, DEFAULT_TIMEOUT_MS);
            if (this.stopped) break;
            handlers.onState(state);
          }
          await this.sleep(this.levelsMs);
        }
      } catch (err) {
        if (this.stopped) break;
        handlers.onError(err instanceof Error ? err : new Error(String(err)));
        this.conn?.close();
        this.conn = null;
        await this.sleep(this.retryMs);
      }
    }
  }
}
