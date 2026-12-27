// /api/dsp: CamillaDSP install state, per-instance DSP settings and live
// control, presets, response preview and REW import. See
// docs/superpowers/specs/2026-12-16-camilladsp-integration-design.md.

import { CalibrationError, playCalibrationSweep } from '../calibration/playback';
import express, { Request, Response } from 'express';
import { authenticateToken, authenticateTokenOrSseTicket } from '../auth';
import { validate, ValidatedRequest } from '../middleware/validate';
import { jobService } from '../services/jobs';
import { camillaDspService } from '../services/camilladsp';
import { dspService } from '../services/dsp';
import { parseRewFilters } from '../dsp/rew';
import { DspConflictError, DspConfigRejectedError } from '../dsp/errors';
import type { LevelStream } from '../dsp/wsClient';
import {
  calibrationSchema,
  sweepSchema,
  dspActionParamsSchema,
  muteBodySchema,
  presetBodySchema,
  responseBodySchema,
  rewImportBodySchema,
  updateDspBodySchema,
  volumeBodySchema,
} from '../dsp/schema';
import type { DspActionName, DspPresetSettings, DspSettings, UpdateDspInput } from '@shared/dsp';

export interface DspRouter extends express.Router {
  /** Ends every open level stream; called during graceful shutdown. */
  closeAllStreams(): void;
}

function sendError(res: Response, err: unknown): void {
  if (err instanceof DspConflictError) {
    res.status(409).json({ error: err.message });
  } else if (err instanceof DspConfigRejectedError) {
    res.status(400).json({ error: `CamillaDSP rejected the configuration: ${err.message}`, code: 'CONFIG_REJECTED' });
  } else {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
}

function startJob(res: Response, label: string, task: () => Promise<string>): void {
  try {
    const job = jobService.start(label, task);
    res.status(202).json({ jobId: job.id, label: job.label });
  } catch (err) {
    res.status(409).json({ error: err instanceof Error ? err.message : String(err) });
  }
}

const notFound = (res: Response) => res.status(404).json({ error: 'Instance not found' });

export function createDspRouter(): DspRouter {
  const router = express.Router() as DspRouter;
  const streams = new Set<{ stream: LevelStream; res: Response }>();

  router.closeAllStreams = () => {
    for (const entry of streams) {
      entry.stream.stop();
      entry.res.end();
    }
    streams.clear();
  };

  // Server-sent events for the editor's meters. Registered before the
  // router-wide authenticateToken so a browser EventSource can authenticate
  // with a single-use ticket (?ticket=), like /api/events.
  router.get('/instances/:id/levels', authenticateTokenOrSseTicket, (req: Request, res: Response) => {
    let stream: LevelStream | null;
    try {
      stream = dspService.levelStream(String(req.params.id));
    } catch (err) {
      return sendError(res, err);
    }
    if (!stream) return notFound(res);

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders?.();
    const write = (type: string, data: unknown) => {
      if (res.writableEnded || res.destroyed) return;
      res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    const entry = { stream, res };
    streams.add(entry);
    stream.start({
      onLevels: levels => write('levels', levels),
      onState: state => write('state', state),
      onError: err => write('dsp-error', { message: err.message }),
    });
    req.on('close', () => {
      stream!.stop();
      streams.delete(entry);
    });
  });

  router.use(authenticateToken);

  router.post('/calibration/sweep', async (req, res) => {
    const input = sweepSchema.safeParse(req.body);
    if (!input.success) {
      return res.status(400).json({ error: 'Select distinct output zones.' });
    }
    const controller = new AbortController();
    res.once('close', () => controller.abort());
    try {
      const { zones, solo, remote, remoteSolo } = input.data;
      const sweep = await playCalibrationSweep(zones, controller.signal, solo, remote, remoteSolo, input.data.timed);
      if (!res.destroyed) res.json(sweep);
    } catch (err) {
      if (res.destroyed) return;
      if (err instanceof CalibrationError) return res.status(409).json({ error: err.message });
      sendError(res, err);
    }
  });

  router.post('/calibration/apply', async (req, res) => {
    const input = calibrationSchema.safeParse(req.body);
    if (!input.success) return res.status(400).json({ error: 'Invalid calibration settings.' });
    try {
      await dspService.saveCalibration(input.data.zones);
      res.json({ ok: true });
    } catch (err) {
      sendError(res, err);
    }
  });

  router.get('/status', async (_req, res) => {
    try {
      res.json(await camillaDspService.getStatus());
    } catch (err) {
      sendError(res, err);
    }
  });

  router.post('/install', (_req, res) => {
    startJob(res, 'Install CamillaDSP', () =>
      camillaDspService.install({ afterInstall: () => dspService.restartAllEnabled() }),
    );
  });

  router.post('/uninstall', async (_req, res) => {
    try {
      const status = await camillaDspService.getStatus();
      if (status.enabledCount > 0) {
        return res.status(409).json({ error: 'Turn off DSP on every zone before removing CamillaDSP' });
      }
    } catch (err) {
      return sendError(res, err);
    }
    startJob(res, 'Uninstall CamillaDSP', () => camillaDspService.uninstall());
  });

  router.post('/response', validate({ body: responseBodySchema }), (req, res) => {
    const { settings } = (req as ValidatedRequest<{ settings: DspSettings }>).validated.body;
    res.json(dspService.previewResponse(settings));
  });

  router.post('/import/rew', validate({ body: rewImportBodySchema }), (req, res) => {
    const { text } = (req as ValidatedRequest<{ text: string }>).validated.body;
    res.json(parseRewFilters(text));
  });

  // ── presets ─────────────────────────────────────────────────────────────

  router.get('/presets', (_req, res) => {
    res.json({ presets: dspService.listPresets() });
  });

  router.post('/presets', validate({ body: presetBodySchema }), (req, res) => {
    const { name, settings } = (req as ValidatedRequest<{ name: string; settings: DspPresetSettings }>).validated.body;
    try {
      res.status(201).json({ preset: dspService.createPreset(name, settings) });
    } catch (err) {
      sendError(res, err);
    }
  });

  router.put('/presets/:id', validate({ body: presetBodySchema }), (req, res) => {
    const { name, settings } = (req as ValidatedRequest<{ name: string; settings: DspPresetSettings }>).validated.body;
    try {
      const preset = dspService.updatePreset(String(req.params.id), name, settings);
      if (!preset) return res.status(404).json({ error: 'Preset not found' });
      res.json({ preset });
    } catch (err) {
      sendError(res, err);
    }
  });

  router.delete('/presets/:id', (req, res) => {
    if (!dspService.deletePreset(String(req.params.id))) return res.status(404).json({ error: 'Preset not found' });
    res.json({ ok: true });
  });

  // ── per instance ────────────────────────────────────────────────────────

  router.get('/instances/:id', async (req, res) => {
    try {
      const view = await dspService.get(String(req.params.id));
      if (!view) return notFound(res);
      res.json(view);
    } catch (err) {
      sendError(res, err);
    }
  });

  router.put('/instances/:id', validate({ body: updateDspBodySchema }), async (req, res) => {
    try {
      const body = (req as ValidatedRequest<UpdateDspInput>).validated.body;
      const view = await dspService.update(String(req.params.id), body);
      if (!view) return notFound(res);
      res.json(view);
    } catch (err) {
      sendError(res, err);
    }
  });

  router.get('/instances/:id/live', async (req, res) => {
    try {
      const live = await dspService.getLive(String(req.params.id));
      if (!live) return notFound(res);
      res.json(live);
    } catch (err) {
      sendError(res, err);
    }
  });

  router.get('/instances/:id/logs', async (req, res) => {
    try {
      const logs = await dspService.getLogs(String(req.params.id));
      if (logs === null) return notFound(res);
      res.json({ logs });
    } catch (err) {
      sendError(res, err);
    }
  });

  // preview, volume and mute before /:action so they are never read as an action.
  router.post('/instances/:id/preview', validate({ body: responseBodySchema }), async (req, res) => {
    try {
      const { settings } = (req as ValidatedRequest<{ settings: DspSettings }>).validated.body;
      if (!(await dspService.preview(String(req.params.id), settings))) return notFound(res);
      res.json({ ok: true });
    } catch (err) {
      sendError(res, err);
    }
  });

  router.post('/instances/:id/volume', validate({ body: volumeBodySchema }), async (req, res) => {
    try {
      const { db } = (req as ValidatedRequest<{ db: number }>).validated.body;
      if (!(await dspService.setVolume(String(req.params.id), db))) return notFound(res);
      res.json({ ok: true });
    } catch (err) {
      sendError(res, err);
    }
  });

  router.post('/instances/:id/mute', validate({ body: muteBodySchema }), async (req, res) => {
    try {
      const { mute } = (req as ValidatedRequest<{ mute: boolean }>).validated.body;
      if (!(await dspService.setMute(String(req.params.id), mute))) return notFound(res);
      res.json({ ok: true });
    } catch (err) {
      sendError(res, err);
    }
  });

  router.post('/instances/:id/:action', validate({ params: dspActionParamsSchema }), async (req, res) => {
    try {
      const { id, action } = (req as ValidatedRequest<unknown, { id: string; action: DspActionName }>).validated.params;
      if (!(await dspService.control(id, action))) return notFound(res);
      res.json({ ok: true });
    } catch (err) {
      sendError(res, err);
    }
  });

  return router;
}

const dspRouter = createDspRouter();
export default dspRouter;
