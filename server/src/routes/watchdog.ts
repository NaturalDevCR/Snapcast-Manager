import { randomUUID } from 'crypto';
import { Router } from 'express';
import { WatchdogService, type Watchdog } from '../services/watchdog';
import { configService } from '../services/config';
import { authenticateToken } from '../auth';

const router = Router();
// Task 27: exported (was module-private) so index.ts's graceful-shutdown
// handler can call stopAutoCleanup() on the SAME instance this router
// actually uses -- services/watchdog.ts has no module-level singleton of
// its own (unlike pipeSources.ts/jobs.ts/snapcastLive.ts), this router's
// own instantiation IS the app's one WatchdogService instance.
export const watchdogService = new WatchdogService();

router.use(authenticateToken);

function sanitizePorts(ports: unknown): number[] | null {
  if (!Array.isArray(ports) || ports.length === 0) return null;
  const parsed = ports.map(p => Number(p));
  if (parsed.some(p => !Number.isInteger(p) || p < 1 || p > 65535)) return null;
  return parsed;
}

/** One entry of the expert editor's JSON, or null when it is not a usable watchdog. */
function parseWatchdog(raw: unknown): Watchdog | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const { id, name, port, ports, description, enabled, autoKillDuplicates } = raw as Record<string, unknown>;
  const validPorts = sanitizePorts(ports ?? [port]);
  if (typeof name !== 'string' || !name.trim() || !validPorts) return null;
  return {
    id: typeof id === 'string' && id ? id : randomUUID(),
    name,
    ports: validPorts,
    ...(typeof description === 'string' && { description }),
    enabled: enabled !== false,
    autoKillDuplicates: autoKillDuplicates === true,
  };
}

// GET /api/watchdog/sources - List detected TCP sources from config
router.get('/sources', async (req, res) => {
  try {
    const sources = await configService.getTcpSources();
    res.json(sources);
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch TCP sources' });
  }
});

// GET /api/watchdog - List all watchdogs
router.get('/', async (req, res) => {
  try {
    const watchdogs = await watchdogService.getWatchdogs();
    res.json(watchdogs);
  } catch (error) {
    res.status(500).json({ error: 'Failed to load watchdogs' });
  }
});

// PUT /api/watchdog/bulk - Bulk update watchdogs (Expert Mode)
router.put('/bulk', async (req, res) => {
  try {
    if (!Array.isArray(req.body)) {
      res.status(400).json({ error: 'Body must be an array of watchdogs' });
      return;
    }
    const watchdogs: Watchdog[] = [];
    for (const [index, raw] of req.body.entries()) {
      const watchdog = parseWatchdog(raw);
      if (!watchdog || watchdogs.some(w => w.id === watchdog.id)) {
        res.status(400).json({ error: `Entry ${index + 1} needs a name, ports between 1 and 65535, and its own id` });
        return;
      }
      watchdogs.push(watchdog);
    }
    await watchdogService.save(watchdogs);
    res.json({ success: true, count: watchdogs.length, watchdogs });
  } catch (error) {
    res.status(500).json({ error: 'Failed to bulk save watchdogs' });
  }
});

// POST /api/watchdog - Add a watchdog
router.post('/', async (req, res) => {
  try {
    const { name, port, description, enabled, autoKillDuplicates } = req.body;
    let { ports } = req.body;
    if (!ports && port) ports = [port];
    const validPorts = sanitizePorts(ports);
    if (!name || !validPorts) {
      res.status(400).json({ error: 'Name and valid Ports (1-65535) are required' });
      return;
    }
    const watchdog = await watchdogService.addWatchdog({ name, ports: validPorts, description, enabled, autoKillDuplicates });
    res.status(201).json(watchdog);
  } catch (error) {
    res.status(500).json({ error: 'Failed to create watchdog' });
  }
});

// PUT /api/watchdog/:id - Update a watchdog
router.put('/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { name, ports, description, enabled, autoKillDuplicates } = req.body;
    if (name !== undefined && (typeof name !== 'string' || !name.trim())) {
      res.status(400).json({ error: 'Name must be a non-empty text' });
      return;
    }
    const changes: Partial<Watchdog> = {
      ...(name !== undefined && { name }),
      ...(description !== undefined && { description }),
      ...(enabled !== undefined && { enabled: enabled === true }),
      ...(autoKillDuplicates !== undefined && { autoKillDuplicates: autoKillDuplicates === true }),
    };
    if (ports !== undefined) {
      const validPorts = sanitizePorts(ports);
      if (!validPorts) {
        res.status(400).json({ error: 'Ports must be an array of integers between 1 and 65535' });
        return;
      }
      changes.ports = validPorts;
    }
    const watchdog = await watchdogService.updateWatchdog(id, changes);
    if (!watchdog) {
      res.status(404).json({ error: 'Watchdog not found' });
      return;
    }
    res.json(watchdog);
  } catch (error) {
    res.status(500).json({ error: 'Failed to update watchdog' });
  }
});

// DELETE /api/watchdog/:id - Delete a watchdog
router.delete('/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const success = await watchdogService.deleteWatchdog(id);
    if (!success) {
      res.status(404).json({ error: 'Watchdog not found' });
      return;
    }
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: 'Failed to delete watchdog' });
  }
});

// GET /api/watchdog/:id/stats - Get real-time stats
router.get('/:id/stats', async (req, res) => {
  try {
    const { id } = req.params;
    const stats = await watchdogService.getStats(id);
    res.json(stats);
  } catch (error) {
    res.status(500).json({ error: 'Failed to get stats' });
  }
});

// POST /api/watchdog/:id/disconnect - Disconnect individual socket
router.post('/:id/disconnect', async (req, res) => {
  try {
    const { id } = req.params;
    const { peerIp, peerPort } = req.body;
    // Strict validation: these values are passed to a shell command
    const ipOk = typeof peerIp === 'string' && /^[0-9a-fA-F.:\[\]]+$/.test(peerIp);
    const portNum = Number(peerPort);
    if (!ipOk || !Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      res.status(400).json({ error: 'A valid Peer IP and Port are required' });
      return;
    }
    const success = await watchdogService.killConnection(id, peerIp, portNum);
    res.json({ success });
  } catch (error) {
    res.status(500).json({ error: 'Failed to disconnect socket' });
  }
});

export default router;
