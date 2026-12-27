import type { CalibrationSweep } from '@shared/roomCalibration';
import { fetchApi } from '../utils/api';

export const PLAYBACK_SESSION_MS = 30 * 60 * 1000;

export interface PlayRequest {
  action: 'sweep';
  clients: string[];
  solo?: string;
  timed: boolean;
}

export type Play = (body: PlayRequest, signal: AbortSignal) => Promise<CalibrationSweep>;

// A linked page may only trigger fixed calibration sweeps for the Snapclients
// explicitly approved in this window. Never forward paths or local DSP IDs.
export function approvedSweep(body: PlayRequest, allowed: ReadonlySet<string>) {
  if (
    body?.action !== 'sweep' ||
    !Array.isArray(body.clients) ||
    !body.clients.length ||
    typeof body.timed !== 'boolean' ||
    new Set(body.clients).size !== body.clients.length ||
    !body.clients.every((id) => allowed.has(id)) ||
    (body.solo !== undefined && !body.clients.includes(body.solo))
  )
    throw Error('unauthorizedZone');
  return { zones: [], remote: body.clients, remoteSolo: body.solo, timed: body.timed };
}

export function playThroughServer(
  channel: MessagePort,
  clients: string[],
  onStatus: (key: string) => void,
  leave: () => void,
) {
  const allowed = new Set(clients);
  const expires = Date.now() + PLAYBACK_SESSION_MS;
  let active: AbortController | undefined;
  channel.onmessage = async (event) => {
    if (event.data === 'disconnect' || Date.now() >= expires) return leave();
    const reply = event.ports[0];
    if (!reply) return;
    if (active) {
      reply.postMessage({ error: 'Another measurement is running.' });
      reply.close();
      return;
    }
    const controller = new AbortController();
    active = controller;
    reply.onmessage = () => controller.abort();
    try {
      const body = approvedSweep(event.data, allowed);
      onStatus('playing');
      const sweep = await fetchApi<CalibrationSweep>('/dsp/calibration/sweep', {
        method: 'POST',
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      reply.postMessage(sweep);
      onStatus('played');
    } catch (e) {
      if (!controller.signal.aborted) reply.postMessage({ error: (e as Error).message });
      onStatus(controller.signal.aborted ? 'stopped' : 'playFailed');
    } finally {
      reply.close();
      active = undefined;
    }
  };
  return () => active?.abort();
}
