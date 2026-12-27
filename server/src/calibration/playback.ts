import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type Socket } from 'node:net';
import { setTimeout as wait } from 'node:timers/promises';
import db from '../database';
import { executeSnapcastRpc as rpc } from '../utils/snapcastRpc';
import { snapclientInstanceService } from '../services/snapclientInstances';
import { dspService } from '../services/dsp';
import type { SnapcastGetStatusResult, SnapcastServerState } from '@shared/snapcast';
import type { CalibrationSweep } from '@shared/roomCalibration';
import { CHUNK_MS, makeSweep, makeMarker, markerSpacing, sweepOffset, SWEEP_RATE } from './sweep';

const JOURNAL_KEY = 'calibration_playback';
const LOOPBACK = '127.0.0.1';
type Restoration = {
  streamId: string;
  groups: { id: string; originalStream: string }[];
  mutedZones?: string[];
  mutedClients?: string[];
};
let active = false;

export class CalibrationError extends Error {}

function currentState(): Promise<SnapcastServerState> {
  return rpc<SnapcastGetStatusResult>('Server.GetStatus').then((result) => result.server);
}

export function selectGroups(
  state: SnapcastServerState,
  clients: string[],
  muted: string[] = [],
): Restoration['groups'] {
  const chosen = new Set(clients);
  if (chosen.size !== clients.length) {
    throw new CalibrationError(
      'Two outputs share a Snapcast client ID. Check their host IDs and instance numbers.',
    );
  }
  const groups = state.groups.filter((group) =>
    group.clients.some((client) => chosen.has(client.id)),
  );
  const listeners = groups.flatMap((group) =>
    group.muted
      ? []
      : group.clients.filter(
          (client) =>
            client.connected &&
            (!client.config.volume.muted || muted.includes(client.id)) &&
            client.config.volume.percent > 0,
        ),
  );
  if (clients.some((id) => !listeners.some((client) => client.id === id))) {
    throw new CalibrationError(
      'Each selected zone must be connected, unmuted and have a playback volume above zero.',
    );
  }
  if (listeners.some((client) => !chosen.has(client.id))) {
    throw new CalibrationError(
      'A selected Snapcast group has other audible outputs. Include them in the measurement or mute them first.',
    );
  }
  return groups.map((group) => ({ id: group.id, originalStream: group.stream_id }));
}

function journal(): Restoration | undefined {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(JOURNAL_KEY) as
    { value: string } | undefined;
  return row && (JSON.parse(row.value) as Restoration);
}

function saveJournal(saved: Restoration) {
  db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(
    JOURNAL_KEY,
    JSON.stringify(saved),
  );
}

async function restoreRoutes(saved: Restoration) {
  const state = await currentState();
  // Only clear mutes issued for this sweep. Preserve any volume adjustment
  // made on the remote device while it was muted.
  const clients = state.groups.flatMap((g) => g.clients);
  const mutes = await Promise.allSettled(
    (saved.mutedClients ?? []).map(async (id) => {
      const client = clients.find((c) => c.id === id);
      if (!client)
        throw new CalibrationError('Unable to restore a remote client. Check its mute state.');
      if (client.config.volume.muted) {
        await rpc('Client.SetVolume', { id, volume: { ...client.config.volume, muted: false } });
      }
      saved.mutedClients = saved.mutedClients?.filter((pending) => pending !== id);
      saveJournal(saved);
    }),
  );
  const results = await Promise.allSettled(
    saved.groups.map(async (group) => {
      const current = state.groups.find((item) => item.id === group.id);
      if (current?.stream_id !== saved.streamId) return;
      if (!state.streams.some((stream) => stream.id === group.originalStream)) {
        throw new CalibrationError(
          'The original Snapcast stream is unavailable. Select another source for the group.',
        );
      }
      await rpc('Group.SetStream', { id: group.id, stream_id: group.originalStream });
    }),
  );
  const failure = [...results, ...mutes].find((result) => result.status === 'rejected');
  if (failure?.status === 'rejected') throw failure.reason;
  if (state.streams.some((stream) => stream.id === saved.streamId)) {
    await rpc('Stream.RemoveStream', { id: saved.streamId });
  }
}

export async function restoreCalibrationPlayback(): Promise<void> {
  const saved = journal();
  if (!saved) return;
  // Each selected output was verified unmuted before the sweep. Recover the
  // local DSPs even if Snapserver became unreachable during the recording.
  const pending: string[] = [];
  for (const id of saved.mutedZones ?? []) {
    try {
      const live = await dspService.getLive(id);
      if (live?.mute === true) await dspService.setMute(id, false);
      else if (live && live.mute === null && (await dspService.get(id))?.enabled) pending.push(id);
    } catch {
      pending.push(id);
    }
  }
  saved.mutedZones = pending;
  saveJournal(saved);
  await restoreRoutes(saved);
  if (pending.length) {
    throw new CalibrationError('Some outputs could not be unmuted. Check CamillaDSP and retry.');
  }
  db.prepare('DELETE FROM settings WHERE key = ?').run(JOURNAL_KEY);
}

async function selectedClientIds(zones: string[]): Promise<string[]> {
  return Promise.all(
    zones.map(async (id) => {
      const instance = snapclientInstanceService.getInstance(id);
      if (!instance) throw new CalibrationError('A selected zone no longer exists.');
      const live = await dspService.getLive(id);
      if (!live?.running || live.mute !== false) {
        throw new CalibrationError(
          `Enable CamillaDSP and unmute ${instance.name} before measuring.`,
        );
      }
      const hostId = instance.hostId || instance.id;
      return instance.instanceNum === 1 ? hostId : `${hostId}#${instance.instanceNum}`;
    }),
  );
}

interface Timing {
  marker: Buffer;
  isolate: (muted: boolean) => Promise<void>;
}

async function sendSweep(
  socket: Socket,
  reference: Buffer,
  signal: AbortSignal,
  timing?: Timing,
): Promise<void> {
  const frames = (SWEEP_RATE * CHUNK_MS) / 1000;
  const packet = Buffer.alloc(frames * 4);
  const silenceBefore = 1000 / CHUNK_MS;
  const silenceAfter = 4000 / CHUNK_MS;
  const payload = timing ? Buffer.alloc(markerSpacing * 2 + timing.marker.length) : reference;
  if (timing) {
    timing.marker.copy(payload);
    reference.copy(payload, sweepOffset * 2);
    timing.marker.copy(payload, markerSpacing * 2);
  }
  const sweepChunks = payload.length / 2 / frames;
  const start = performance.now();
  // Keep sending silence during control requests so the stream clock
  // continues to advance. Never race restoration against a pending mute.
  let switching: Promise<void> | undefined;
  let failed = false;
  let ready = true;
  try {
    for (let index = 0; index < silenceBefore + sweepChunks + silenceAfter; index++) {
      signal.throwIfAborted();
      if (socket.destroyed)
        throw new CalibrationError('Snapserver disconnected from the sweep source.');
      const sourceChunk = index - silenceBefore;
      const ms = sourceChunk * CHUNK_MS;
      if (timing && (ms === 4200 || ms === 13400)) {
        ready = false;
        switching = timing.isolate(ms === 4200).then(
          () => {
            ready = true;
          },
          () => {
            failed = true;
          },
        );
      }
      if (
        failed ||
        (!ready && (sourceChunk * frames === sweepOffset || sourceChunk * frames === markerSpacing))
      ) {
        throw new CalibrationError(
          'Output switching missed the timing reference. Repeat the measurement.',
        );
      }
      if (sourceChunk >= 0 && sourceChunk < sweepChunks) {
        for (let i = 0; i < frames; i++) {
          const value = payload.readInt16LE((sourceChunk * frames + i) * 2);
          packet.writeInt16LE(value, i * 4);
          packet.writeInt16LE(value, i * 4 + 2);
        }
      } else {
        packet.fill(0);
      }
      if (!socket.write(Buffer.from(packet))) await once(socket, 'drain', { signal });
      await wait(Math.max(1, start + (index + 1) * CHUNK_MS - performance.now()), undefined, {
        signal,
      });
    }
  } finally {
    await switching;
  }
}

export async function playCalibrationSweep(
  zones: string[],
  requestSignal: AbortSignal,
  solo?: string,
  remote: string[] = [],
  remoteSolo?: string,
  timed = false,
): Promise<CalibrationSweep> {
  if (active) throw new CalibrationError('Another room measurement is already running.');
  active = true;

  const source = createServer();
  let socket: Socket | undefined;
  let saved = false;
  const signal = AbortSignal.any([requestSignal, AbortSignal.timeout(35000)]);
  source.on('connection', (incoming) => {
    incoming.on('error', () => incoming.destroy());
    if (socket) incoming.destroy();
    else socket = incoming;
  });

  try {
    await restoreCalibrationPlayback();
    const local = await selectedClientIds(zones);
    const ids = [...local, ...remote];
    const state = await currentState();
    const groups = selectGroups(state, ids);
    if (
      groups.some((group) => !state.streams.some((stream) => stream.id === group.originalStream))
    ) {
      throw new CalibrationError('Select a valid source for every group before measuring.');
    }
    signal.throwIfAborted();

    const listening = once(source, 'listening', { signal });
    source.listen(0, LOOPBACK);
    await listening;
    const port = (source.address() as { port: number }).port;
    const streamId = `Room-calibration-${randomUUID()}`;
    const recovery = { streamId, groups, mutedZones: [] as string[], mutedClients: [] as string[] };
    saveJournal(recovery);
    saved = true;
    await rpc('Stream.AddStream', {
      streamUri: `tcp://${LOOPBACK}:${port}?name=${streamId}&mode=client&sampleformat=${SWEEP_RATE}:16:2&chunk_ms=${CHUNK_MS}&codec=flac`,
    });

    for (let retry = 0; !socket && retry < 30; retry++) await wait(100, undefined, { signal });
    if (!socket)
      throw new CalibrationError('Snapserver could not connect to the local sweep source.');

    for (const group of groups) {
      signal.throwIfAborted();
      await rpc('Group.SetStream', { id: group.id, stream_id: streamId });
    }
    // Isolate one DSP even when multiple zones share a Snapcast group.
    // Keep all selected groups on the test source so music cannot leak in.
    if (!timed && (solo || remoteSolo)) {
      for (const id of zones) {
        if (id === solo) continue;
        signal.throwIfAborted();
        recovery.mutedZones.push(id);
        saveJournal(recovery);
        if (!(await dspService.setMute(id, true))) {
          throw new CalibrationError('An output disappeared during the measurement.');
        }
      }
      const clients = state.groups.flatMap((g) => g.clients);
      for (const id of remote) {
        if (id === remoteSolo) continue;
        signal.throwIfAborted();
        const { volume } = clients.find((c) => c.id === id)!.config;
        recovery.mutedClients.push(id);
        saveJournal(recovery);
        await rpc('Client.SetVolume', { id, volume: { ...volume, muted: true } });
      }
    }
    const reference = makeSweep();
    const marker = timed ? makeMarker() : undefined;
    const isolate = async (muted: boolean) => {
      const listen = solo ? local[zones.indexOf(solo)] : remoteSolo;
      if (!listen) return;
      const current = await currentState();
      const clients = current.groups.flatMap((g) => g.clients);
      const others = ids.filter((id) => id !== listen);
      for (const id of others) {
        const client = clients.find((c) => c.id === id);
        if (!client?.connected || client.config.volume.muted === muted)
          throw new CalibrationError('Client mute state changed during timing measurement.');
      }
      if (muted) {
        recovery.mutedClients = others;
        saveJournal(recovery);
      }
      const changes = await Promise.allSettled(
        others.map((id) => {
          const { volume } = clients.find((c) => c.id === id)!.config;
          return rpc('Client.SetVolume', { id, volume: { ...volume, muted } });
        }),
      );
      if (changes.some((result) => result.status === 'rejected'))
        throw new CalibrationError('Client mute failed.');
      if (!muted) {
        recovery.mutedClients = [];
        saveJournal(recovery);
      }
    };
    await sendSweep(socket, reference, signal, marker ? { marker, isolate } : undefined);
    const final = await currentState();
    for (const id of recovery.mutedClients) {
      const client = final.groups.flatMap((g) => g.clients).find((c) => c.id === id);
      if (!client?.connected || !client.config.volume.muted) {
        throw new CalibrationError(
          'Remote output changed during isolation. Repeat the measurement.',
        );
      }
    }
    const after = selectGroups(final, ids, recovery.mutedClients);
    if (after.some((group) => group.originalStream !== streamId)) {
      throw new CalibrationError(
        'The room routing changed during playback. Repeat the measurement.',
      );
    }
    signal.throwIfAborted();
    return {
      sampleRate: SWEEP_RATE,
      reference: reference.toString('base64'),
      timing: marker
        ? { marker: marker.toString('base64'), sweepOffset, markerSpacing }
        : undefined,
    };
  } finally {
    socket?.destroy();
    source.close();
    try {
      if (saved) await restoreCalibrationPlayback();
    } finally {
      active = false;
    }
  }
}
