import express, { Request, Response } from 'express';
import { snapclientInstanceService, OutputSelectionError, ToneError } from '../services/snapclientInstances';
import { dspService } from '../services/dsp';
import { authenticateToken } from '../auth';
import { validate, ValidatedRequest } from '../middleware/validate';
import {
  controlSnapclientInstanceParamsSchema,
  createSnapclientInstanceBodySchema,
  testOutputToneBodySchema,
} from '../schemas/snapclientInstances';
import type {
  ControlSnapclientInstanceParams,
  CreateSnapclientInstanceInput,
  TestOutputToneInput,
} from '@shared/snapclientInstances';

const router = express.Router();
router.use(authenticateToken);

function sendError(res: Response, err: any) {
  if (err instanceof OutputSelectionError) return res.status(400).json({ error: err.message });
  if (err instanceof ToneError) return res.status(409).json({ error: err.message, pcm: err.pcm });
  return res.status(500).json({ error: err.message });
}

router.get('/devices', async (_req: Request, res: Response) => {
  try {
    const [devices, instances] = await Promise.all([
      snapclientInstanceService.listAudioDevices(),
      snapclientInstanceService.listInstances(),
    ]);
    const usedHwIds = instances.map(i => i.soundcard);
    const devicesWithUsage = devices.map(d => ({ ...d, inUse: usedHwIds.includes(d.hwId) }));
    res.json({ devices: devicesWithUsage });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Physical ports under /dev/snd/by-path, with the instance using each one.
router.get('/outputs', async (_req: Request, res: Response) => {
  try {
    const [outputs, silentUsbAudio] = await Promise.all([
      snapclientInstanceService.listOutputs(),
      snapclientInstanceService.listSilentUsbAudio(),
    ]);
    res.json({ outputs, silentUsbAudio });
  } catch (err: any) {
    sendError(res, err);
  }
});

// Read-only: the PCM each zone uses now and which process holds it.
router.get('/diagnostics', async (_req: Request, res: Response) => {
  try {
    res.json({ zones: await snapclientInstanceService.diagnoseZones() });
  } catch (err: any) {
    sendError(res, err);
  }
});

// Test tone on a port before saving it.
router.post('/outputs/tone', validate({ body: testOutputToneBodySchema }), async (req: Request, res: Response) => {
  try {
    const { outputPath, outputDev, outputMode } = (req as ValidatedRequest<TestOutputToneInput>).validated.body;
    res.json(await snapclientInstanceService.testOutputTone(outputPath, outputDev, outputMode));
  } catch (err: any) {
    sendError(res, err);
  }
});

// Test tone on an instance's own output.
router.post('/:id/tone', async (req: Request, res: Response) => {
  try {
    const result = await snapclientInstanceService.testInstanceTone(req.params.id);
    if (!result) return res.status(404).json({ error: 'Instance not found' });
    res.json(result);
  } catch (err: any) {
    sendError(res, err);
  }
});

router.get('/', async (_req: Request, res: Response) => {
  try {
    const instances = await snapclientInstanceService.listInstances();
    const dsp = await dspService.summaries(instances.map(i => i.id));
    res.json({ instances: instances.map(i => ({ ...i, dsp: dsp[i.id] })) });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/', validate({ body: createSnapclientInstanceBodySchema }), async (req: Request, res: Response) => {
  try {
    // Task 23: the parsed/coerced output of createSnapclientInstanceBodySchema
    // -- host/port already defaulted -- not the raw req.body.
    const data = (req as ValidatedRequest<CreateSnapclientInstanceInput>).validated.body;
    const instance = await snapclientInstanceService.createInstance(data);
    res.json({ instance });
  } catch (err: any) {
    sendError(res, err);
  }
});

// PUT /:id (update) -- NOT migrated to validate(): the pre-migration route
// had no input validation at all (the raw body went straight to
// snapclientInstanceService.updateInstance()), so there is no pre-existing
// check to preserve here -- see schemas/snapclientInstances.ts's header
// comment. Left as-is, matching task-23-brief.md's scope of migrating
// existing ad-hoc checks rather than adding new validation elsewhere.
router.put('/:id', async (req: Request, res: Response) => {
  try {
    const instance = await snapclientInstanceService.updateInstance(req.params.id, req.body);
    if (!instance) return res.status(404).json({ error: 'Instance not found' });
    // A new name or sound card changes the DSP config too.
    await dspService.onInstanceUpdated(instance.id);
    res.json({ instance });
  } catch (err: any) {
    sendError(res, err);
  }
});

router.delete('/:id', async (req: Request, res: Response) => {
  try {
    // DSP first: its unit plays to the card the instance is about to free.
    await dspService.onInstanceDeleted(req.params.id);
    const deleted = await snapclientInstanceService.deleteInstance(req.params.id);
    if (!deleted) return res.status(404).json({ error: 'Instance not found' });
    res.json({ message: 'Instance deleted' });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

router.post(
  '/:id/:action',
  validate({ params: controlSnapclientInstanceParamsSchema }),
  async (req: Request, res: Response) => {
    try {
      const { id, action } = (req as ValidatedRequest<unknown, ControlSnapclientInstanceParams>).validated.params;
      const ok = await snapclientInstanceService.controlInstance(id, action);
      if (!ok) return res.status(404).json({ error: 'Instance not found' });
      await dspService.onInstanceControlled(id, action);
      const status = await snapclientInstanceService.getInstanceStatus(id);
      res.json({ message: `Instance ${action}ed`, status });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  }
);

router.get('/:id/logs', async (req: Request, res: Response) => {
  try {
    const logs = await snapclientInstanceService.getInstanceLogs(req.params.id);
    if (logs === null) return res.status(404).json({ error: 'Instance not found' });
    res.json({ logs });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

export default router;
