import express, { Request, Response } from 'express';
import { EventEmitter } from 'events';
import { authenticateTokenOrSseTicket } from '../auth';
import { snapcastLive } from '../services/snapcastLive';
import { jobService, jobEvents, type Job } from '../services/jobs';
import { activeState } from '../platform/systemd';
import type { SnapcastGetStatusResult } from '@shared/snapcast';
import type { SseEvent, ServiceStatusEntry } from '@shared/events';

// Task 25: `GET /api/events` -- a Server-Sent Events stream multiplexing
// three narrowly-scoped sources onto one connection per client (design-spec
// §4.3/finding #20): snapcast state (pushed by snapcastLive.ts's
// notification-driven cache, requirement 1), service status (polled
// server-side here, only emitted on an actual change), and job progress
// (pushed by services/jobs.ts's `jobEvents` emitter). This is deliberately
// NOT a general pub/sub framework -- exactly these three sources, wired
// directly, per the task brief.
//
// Every piece of per-connection state below (the service-status polling
// interval, its `lastSent` diff snapshot, and the listeners added to
// `snapcastLive`/`jobEvents`) lives inside the GET handler's own closure,
// created fresh per request and torn down on `req.on('close', ...)` -- so
// concurrent SSE clients (this is a multi-tab/multi-device app) never share
// or clobber each other's polling state, and a disconnect can never leak a
// listener or a live `setInterval`.

/** Services polled for status -- mirrors services/system.ts's getDashboardMetrics() service list. */
const DEFAULT_MONITORED_SERVICES = ['snapserver', 'snapclient', 'shairport-sync', 'mpd', 'mympd'] as const;
const DEFAULT_POLL_INTERVAL_MS = 5000;
/**
 * A quiet stream looks idle to the server's own 2-minute socket timeout and
 * to a reverse proxy's 60 s one, so both used to drop it over and over.
 */
const DEFAULT_HEARTBEAT_INTERVAL_MS = 25_000;

export interface EventsRouterDeps {
  /** Emits 'update' with the new SnapcastGetStatusResult (or null) whenever the cache changes. */
  snapcastEvents: EventEmitter;
  getCachedSnapcastStatus: () => SnapcastGetStatusResult | null;
  /** Emits 'update' with a `Job` whenever job state changes. */
  jobEventsEmitter: EventEmitter;
  getCurrentJob: () => Job | undefined;
  activeState: (unit: string) => Promise<string>;
  services: readonly string[];
  pollIntervalMs: number;
  heartbeatIntervalMs: number;
}

const defaultDeps: EventsRouterDeps = {
  snapcastEvents: snapcastLive,
  getCachedSnapcastStatus: () => snapcastLive.getCachedStatus(),
  jobEventsEmitter: jobEvents,
  getCurrentJob: () => jobService.getCurrent(),
  activeState,
  services: DEFAULT_MONITORED_SERVICES,
  pollIntervalMs: DEFAULT_POLL_INTERVAL_MS,
  heartbeatIntervalMs: DEFAULT_HEARTBEAT_INTERVAL_MS,
};

function writeSseEvent(res: Response, event: SseEvent): void {
  if (res.writableEnded || res.destroyed) return;
  res.write(`event: ${event.type}\n`);
  res.write(`data: ${JSON.stringify(event.data)}\n\n`);
}

function sameServiceStatuses(a: ServiceStatusEntry[], b: ServiceStatusEntry[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((entry, i) => entry.service === b[i].service && entry.status === b[i].status);
}

/** The default export's return type, plus the one extra method Task 27's graceful shutdown needs. */
export interface EventsRouter extends express.Router {
  /**
   * Task 27, Part 2: sends every currently-connected SSE client a `shutdown`
   * event (see shared/events.ts's `ShutdownSseEvent`) and ends its
   * response, then clears this router's connection-tracking set. Called
   * from server/src/shutdown.ts's gracefulShutdown() during SIGTERM/SIGINT
   * handling. Safe to call with zero connections open (a no-op), and safe
   * to call more than once (the set is only ever emptied, never
   * re-populated by this method).
   */
  closeAllConnections(): void;
}

/**
 * Builds the events router. Production code uses the default export below
 * (real snapcastLive/jobService/systemd, 5s poll); tests call this directly
 * with fakes and a short `pollIntervalMs` so cleanup-on-disconnect and
 * change-only-emission are deterministic and fast to verify.
 */
export function createEventsRouter(deps: Partial<EventsRouterDeps> = {}): EventsRouter {
  const d: EventsRouterDeps = { ...defaultDeps, ...deps };
  const router = express.Router() as EventsRouter;

  // Task 28: accepts either a normal Bearer header OR a single-use SSE
  // ticket (?ticket=) minted by POST /api/auth/sse-ticket -- see auth.ts's
  // authenticateTokenOrSseTicket for the full auth-fallback design. A
  // plain browser EventSource can't set the Authorization header, so the
  // ticket path is what a real client actually uses; the header path
  // stays available unchanged for any other API consumer.
  router.use(authenticateTokenOrSseTicket);

  // Task 27, Part 2: every currently-open SSE response, tracked so a
  // graceful shutdown can notify and cleanly end each one instead of just
  // dropping the process out from under them (routes/events.ts previously
  // had no such tracking mechanism at all -- see the task brief). Scoped to
  // THIS router instance (a closure variable, not module-level state) so
  // that createEventsRouter() calls in tests never share connections with
  // each other or with the production singleton below.
  const activeConnections = new Set<Response>();

  router.get('/', (req: Request, res: Response) => {
    activeConnections.add(res);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      // Belt-and-braces for any reverse proxy this ever ends up behind
      // (nginx buffers proxied responses by default, which would defeat
      // SSE); harmless when served directly, as this app is today.
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders?.();

    // Send whatever is already known immediately, so a client doesn't sit
    // blank until the next tick/notification.
    writeSseEvent(res, { type: 'snapcast', data: d.getCachedSnapcastStatus() });
    const currentJob = d.getCurrentJob();
    if (currentJob) writeSseEvent(res, { type: 'job', data: currentJob });

    // ---- snapcast: pushed by snapcastLive's notification-driven cache ----
    const onSnapcastUpdate = (status: SnapcastGetStatusResult | null) => {
      writeSseEvent(res, { type: 'snapcast', data: status });
    };
    d.snapcastEvents.on('update', onSnapcastUpdate);

    // ---- job: pushed by jobService's log()/start()/finish hook ----
    const onJobUpdate = (job: Job) => {
      writeSseEvent(res, { type: 'job', data: job });
    };
    d.jobEventsEmitter.on('update', onJobUpdate);

    // ---- service-status: polled here, emitted only when something changed ----
    let lastServiceStatuses: ServiceStatusEntry[] | null = null;
    let polling = false;
    const pollServiceStatuses = async () => {
      if (polling) return; // a slow systemctl must not pile up calls
      polling = true;
      try {
        const results = await Promise.all(
          d.services.map(async (service) => ({ service, status: await d.activeState(`${service}.service`) })),
        );
        if (!lastServiceStatuses || !sameServiceStatuses(lastServiceStatuses, results)) {
          lastServiceStatuses = results;
          writeSseEvent(res, { type: 'service-status', data: results });
        }
      } catch (err: any) {
        console.error('[events] service-status poll failed:', err?.message ?? err);
      } finally {
        polling = false;
      }
    };
    void pollServiceStatuses(); // fire immediately so the client gets a baseline without waiting a full interval
    const serviceInterval = setInterval(pollServiceStatuses, d.pollIntervalMs);

    // A comment line: EventSource ignores it.
    const heartbeat = setInterval(() => {
      if (!res.writableEnded && !res.destroyed) res.write(': keep-alive\n\n');
    }, d.heartbeatIntervalMs);

    let cleanedUp = false;
    const cleanup = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      clearInterval(serviceInterval);
      clearInterval(heartbeat);
      d.snapcastEvents.off('update', onSnapcastUpdate);
      d.jobEventsEmitter.off('update', onJobUpdate);
      activeConnections.delete(res);
    };

    req.on('close', cleanup);
    res.on('error', cleanup);
  });

  router.closeAllConnections = () => {
    for (const res of activeConnections) {
      try {
        writeSseEvent(res, { type: 'shutdown', data: { message: 'Server is shutting down' } });
        res.end();
      } catch {
        // Best-effort -- the connection may already be half-closed; the
        // 'close'/'error' listeners registered above will still run and
        // remove it from activeConnections via cleanup().
      }
    }
    activeConnections.clear();
  };

  return router;
}

export default createEventsRouter();
