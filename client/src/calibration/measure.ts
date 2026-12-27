import { fetchApi } from '../utils/api';
import type { CalibrationSweep } from '@shared/roomCalibration';
import type { Play } from './playback';
import { analyze } from './response';
import { timedSpectrum, type TimedTake } from './timing';

export interface Take {
  combined: number[];
  individual: Record<string, number[]>;
  timing?: TimedTake;
}

export function sweepRequest(ids: string[], peers: Map<string, string>, solo?: string) {
  const zones = ids.filter((id) => !peers.has(id));
  const remote = ids.filter((id) => peers.has(id)).map((id) => peers.get(id)!);
  const remoteSolo = solo ? peers.get(solo) : undefined;
  return {
    zones,
    solo: remoteSolo ? undefined : solo,
    remote: remote.length ? remote : undefined,
    remoteSolo,
  };
}

export async function measure(
  deviceId: string,
  zones: string[],
  separate: boolean,
  signal: AbortSignal,
  onPhase: (solo?: string) => void,
  onPeak: (value: number) => void,
  peers = new Map<string, string>(),
  timed = false,
  play?: Play,
): Promise<Take> {
  return withMicrophone(deviceId, signal, onPeak, async (record) => {
    // Reuse the same input and capture gain for every pass at this position.
    const timing: TimedTake = { combined: [], individual: {} };
    async function capture(solo?: string) {
      signal.throwIfAborted();
      onPhase(solo);
      const read = await record();
      const request = sweepRequest(zones, peers, solo);
      if (play && (request.zones.length || request.solo)) throw Error('unauthorizedZone');
      const sweep = play
        ? await play(
            { action: 'sweep', clients: request.remote ?? [], solo: request.remoteSolo, timed },
            signal,
          )
        : await fetchApi<CalibrationSweep>('/dsp/calibration/sweep', {
            method: 'POST',
            body: JSON.stringify({ ...request, timed: timed || undefined }),
            signal,
          });
      signal.throwIfAborted();
      if (sweep.sampleRate !== 48000) throw Error('wrongRate');
      const audio = read();
      if (!audio.some((s) => Math.abs(s) > 1e-5)) throw Error('inputSilent');
      const decode = (pcm: string) =>
        Float32Array.from(
          new Int16Array(Uint8Array.from(atob(pcm), (c) => c.charCodeAt(0)).buffer),
          (v) => v / 32768,
        );
      const reference = decode(sweep.reference);
      if (timed) {
        if (!sweep.timing) throw Error('badTiming');
        const { marker, sweepOffset, markerSpacing } = sweep.timing;
        const spectrum = timedSpectrum(
          audio,
          reference,
          decode(marker),
          sweepOffset,
          markerSpacing,
        );
        if (solo) timing.individual[solo] = spectrum;
        else timing.combined = spectrum;
        return spectrum.map(({ re, im }) => 10 * Math.log10(Math.max(1e-12, re * re + im * im)));
      }
      return analyze(audio, reference);
    }

    const combined = await capture();
    const individual: Record<string, number[]> = {};
    if (separate && zones.length > 1) {
      for (const id of zones) individual[id] = await capture(id);
    }
    return { combined, individual, timing: timed ? timing : undefined };
  });
}

async function withMicrophone<T>(
  deviceId: string,
  signal: AbortSignal,
  onPeak: (value: number) => void,
  use: (record: () => Promise<() => Float32Array>) => Promise<T>,
): Promise<T> {
  const ctx = new AudioContext({ sampleRate: 48000 });
  let mic: MediaStream | undefined;
  try {
    if (ctx.sampleRate !== 48000) throw Error('wrongRate');
    await ctx.resume();
    mic = await navigator.mediaDevices.getUserMedia({
      audio: {
        deviceId: { exact: deviceId },
        channelCount: 1,
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      },
    });
    signal.throwIfAborted();
    const track = mic.getAudioTracks()[0]!;
    const settings = track.getSettings();
    if (settings.echoCancellation || settings.noiseSuppression || settings.autoGainControl)
      throw Error('processing');
    await ctx.audioWorklet.addModule('/measurement.js');
    const node = new AudioWorkletNode(ctx, 'measurement');
    const samples = new Float32Array(ctx.sampleRate * 45);
    let offset = 0;
    let peak = 0;
    node.port.onmessage = ({ data }: { data: Float32Array }) => {
      if (offset + data.length > samples.length) return;
      samples.set(data, offset);
      offset += data.length;
      for (const v of data) peak = Math.max(peak, Math.abs(v));
      if (offset % 4096 < data.length) onPeak(peak);
    };
    ctx.createMediaStreamSource(mic).connect(node).connect(ctx.destination);

    async function record() {
      peak = 0;
      offset = 0;
      onPeak(0);
      // Continuity and wireless devices can take several seconds to deliver
      // frames. Do not start playback until the selected input is actually live.
      const deadline = performance.now() + 5000;
      while (offset < 19200 || track.muted) {
        signal.throwIfAborted();
        if (track.readyState === 'ended' || performance.now() >= deadline)
          throw Error('inputUnavailable');
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      signal.throwIfAborted();
      return () => {
        if (track.readyState !== 'live' || track.muted) throw Error('inputLost');
        onPeak(peak);
        return samples.subarray(0, offset);
      };
    }
    return await use(record);
  } finally {
    mic?.getTracks().forEach((track) => track.stop());
    await ctx.close();
  }
}

export async function testMicrophone(
  deviceId: string,
  signal: AbortSignal,
  onPeak: (value: number) => void,
) {
  return withMicrophone(deviceId, signal, onPeak, async (record) => {
    const read = await record();
    for (let i = 0; i < 30; i++) {
      signal.throwIfAborted();
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    signal.throwIfAborted();
    const samples = read();
    if (samples.length < 48000) throw Error('inputLost');
    if (samples.some((s) => Math.abs(s) >= 0.99)) throw Error('clipped');
    if (!samples.some((s) => Math.abs(s) > 1e-5)) throw Error('inputSilent');
  });
}
