// /api/alsa-mixer -- the ALSA mixer page (see services/alsaMixer.ts).
import express, { Request, Response } from 'express';
import type { MixerChange } from '@shared/alsaMixer';
import { authenticateToken } from '../auth';
import { validate, ValidatedRequest } from '../middleware/validate';
import { mixerChangeBodySchema } from '../schemas/alsaMixer';
import { alsaMixerService, MixerError } from '../services/alsaMixer';

const router = express.Router();
router.use(authenticateToken);

function sendError(res: Response, err: unknown) {
  if (err instanceof MixerError) return res.status(err.status).json({ error: err.message });
  return res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
}

router.get('/cards', async (_req: Request, res: Response) => {
  try {
    res.json({ cards: await alsaMixerService.listCards() });
  } catch (err) {
    sendError(res, err);
  }
});

router.get('/cards/:cardId/controls', async (req: Request, res: Response) => {
  try {
    res.json({ controls: await alsaMixerService.getControls(req.params.cardId) });
  } catch (err) {
    sendError(res, err);
  }
});

router.put('/cards/:cardId/controls', validate({ body: mixerChangeBodySchema }), async (req: Request, res: Response) => {
  try {
    const change = (req as ValidatedRequest<MixerChange>).validated.body;
    res.json({ control: await alsaMixerService.setControl(req.params.cardId, change) });
  } catch (err) {
    sendError(res, err);
  }
});

export default router;
