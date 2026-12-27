import { fetchApi } from '../utils/api';
import type { CalibrationSweep } from '@shared/roomCalibration';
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
): Promise<Take> {
  const ctx = new AudioContext({ sampleRate: 48000 });
  let mic: MediaStream | undefined;
  try {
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

    // Reuse the same input and capture gain for every pass at this position.
    const timing: TimedTake = { combined: [], individual: {} };
    async function capture(solo?: string) {
      signal.throwIfAborted();
      onPhase(solo);
      peak = 0;
      offset = 0;
      await new Promise((resolve) => setTimeout(resolve, 400));
      signal.throwIfAborted();
      if (!offset || track.muted || track.readyState === 'ended') throw Error('silent');
      const sweep = await fetchApi<CalibrationSweep>('/dsp/calibration/sweep', {
        method: 'POST',
        body: JSON.stringify({ ...sweepRequest(zones, peers, solo), timed: timed || undefined }),
        signal,
      });
      if (sweep.sampleRate !== ctx.sampleRate || track.readyState !== 'live') throw Error('silent');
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
          samples.subarray(0, offset),
          reference,
          decode(marker),
          sweepOffset,
          markerSpacing,
        );
        if (solo) timing.individual[solo] = spectrum;
        else timing.combined = spectrum;
        return spectrum.map(({ re, im }) => 10 * Math.log10(Math.max(1e-12, re * re + im * im)));
      }
      return analyze(samples.subarray(0, offset), reference);
    }

    const combined = await capture();
    const individual: Record<string, number[]> = {};
    if (separate && zones.length > 1) {
      for (const id of zones) individual[id] = await capture(id);
    }
    return { combined, individual, timing: timed ? timing : undefined };
  } finally {
    mic?.getTracks().forEach((track) => track.stop());
    await ctx.close();
  }
}
