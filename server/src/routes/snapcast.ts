import express, { Request, Response } from 'express';
import { authenticateToken } from '../auth';
import { validate } from '../middleware/validate';
import {
  clientGroupSchema,
  clientLatencySchema,
  clientVolumeSchema,
  groupMuteSchema,
  groupStreamSchema,
  nameSchema,
} from '../schemas/snapcast';
import type { SnapcastGetStatusResult } from '@shared/snapcast';
import { executeSnapcastRpc } from '../utils/snapcastRpc';
import { snapcastLive } from '../services/snapcastLive';

const router = express.Router();

router.use(authenticateToken);

// Task 25: serves from snapcastLive.ts's in-memory cache (kept current by
// its persistent WebSocket connection + notification merges) instead of
// making a fresh HTTP JSON-RPC round trip to snapserver on every poll --
// this is the exact "polling storm" design-spec finding #20 called out.
// Response shape is UNCHANGED (`{ status: <Server.GetStatus result> }`) --
// client/src/stores/snapcast.ts's fetchStatus() keeps working as-is.
//
// Falls back to the original direct RPC call when the cache hasn't warmed
// up yet (server just started, WS not connected yet, or snapserver was
// never reachable) -- this route's public contract (same shape, same
// failure mode) must keep working even before the persistent connection
// has caught up, per the task brief.
router.get('/status', async (req: Request, res: Response) => {
    const cached = snapcastLive.getCachedStatus();
    if (cached) {
        return res.json({ status: cached });
    }
    try {
        const status = await executeSnapcastRpc('Server.GetStatus');
        res.json({ status });
    } catch (error: any) {
        console.error('Snapcast RPC Error:', error);
        res.status(500).json({ error: error.message || 'Failed to communicate with Snapserver RPC' });
    }
});

/** One JSON-RPC write, with its result or snapserver's own message. */
async function sendRpc(res: Response, method: string, params: Record<string, unknown>): Promise<void> {
    try {
        res.json({ success: true, result: await executeSnapcastRpc(method, params) });
    } catch (error: any) {
        console.error(`Snapcast ${method} Error:`, error.message);
        res.status(500).json({ error: error.message || `${method} failed` });
    }
}

router.post('/group/:id/stream', validate({ body: groupStreamSchema }), async (req: Request, res: Response) => {
    // Answers with the bare RPC result, unlike the rest; API clients rely on it.
    try {
        res.json(await executeSnapcastRpc('Group.SetStream', { id: req.params.id, stream_id: req.body.stream_id }));
    } catch (error: any) {
        console.error('Snapcast Group.SetStream Error:', error.message);
        res.status(500).json({ error: error.message });
    }
});

router.post('/group/:id/muted', validate({ body: groupMuteSchema }), (req: Request, res: Response) =>
    sendRpc(res, 'Group.SetMute', { id: req.params.id, mute: req.body.muted }));

router.post('/group/:id/name', validate({ body: nameSchema }), (req: Request, res: Response) =>
    sendRpc(res, 'Group.SetName', { id: req.params.id, name: req.body.name }));

router.post('/client/:id/volume', validate({ body: clientVolumeSchema }), (req: Request, res: Response) =>
    sendRpc(res, 'Client.SetVolume', { id: req.params.id, volume: req.body.volume }));

router.post('/client/:id/name', validate({ body: nameSchema }), (req: Request, res: Response) =>
    sendRpc(res, 'Client.SetName', { id: req.params.id, name: req.body.name }));

router.post('/client/:id/latency', validate({ body: clientLatencySchema }), (req: Request, res: Response) =>
    sendRpc(res, 'Client.SetLatency', { id: req.params.id, latency: req.body.latency }));

// Moves a client to another group, or out into its own. Snapserver only takes
// a group's whole client list, so it is read fresh here: a list from a
// browser that is a moment behind would undo somebody else's change.
router.post('/client/:id/group', validate({ body: clientGroupSchema }), async (req: Request, res: Response) => {
    const { id } = req.params;
    const targetId: string | null = req.body.group_id;
    try {
        const { server } = await executeSnapcastRpc<SnapcastGetStatusResult>('Server.GetStatus');
        const current = server.groups.find(g => g.clients.some(c => c.id === id));
        if (!current) return res.status(404).json({ error: 'Client not found' });
        const target = targetId === null ? current : server.groups.find(g => g.id === targetId);
        if (!target) return res.status(404).json({ error: 'Group not found' });

        const members = target.clients.map(c => c.id);
        const alreadyThere = targetId === null ? members.length === 1 : target === current;
        if (alreadyThere) return res.json({ success: true });

        // Snapserver gives a client left out of its group's list a new group.
        const clients = targetId === null ? members.filter(m => m !== id) : [...members, id];
        await sendRpc(res, 'Group.SetClients', { id: target.id, clients });
    } catch (error: any) {
        console.error('Snapcast Server.GetStatus Error:', error.message);
        res.status(500).json({ error: error.message });
    }
});

// Makes snapserver forget a client. One that is connected would come straight
// back with its name, volume and group lost, so that is refused.
router.delete('/client/:id', async (req: Request, res: Response) => {
    const { id } = req.params;
    try {
        const { server } = await executeSnapcastRpc<SnapcastGetStatusResult>('Server.GetStatus');
        const client = server.groups.flatMap(g => g.clients).find(c => c.id === id);
        if (!client) return res.status(404).json({ error: 'Client not found' });
        if (client.connected) return res.status(409).json({ error: 'This client is connected. Stop it first.' });
        await sendRpc(res, 'Server.DeleteClient', { id });
    } catch (error: any) {
        console.error('Snapcast Server.GetStatus Error:', error.message);
        res.status(500).json({ error: error.message });
    }
});

export default router;
