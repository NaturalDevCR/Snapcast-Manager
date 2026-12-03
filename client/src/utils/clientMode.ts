// clientMode.ts -- which shell (server or client) a page belongs to.
//
// Layout.vue and AppSidebar.vue used to decide this from the route alone,
// and the install mode (SNAPCAST_MODE, from GET /api/status) was fetched in
// Layout's onMounted -- after the first paint. On a client-only install
// that meant `/` (after login, the logo link, the end of onboarding)
// rendered the server dashboard and server menus until the request came
// back and redirected, and any other non-/client route (e.g. /logs without
// the filter) kept the server menus for good. The router guard now resolves
// the mode before navigating (see router/index.ts) and these helpers make
// a client-only install always render the client shell.

export type SnapcastMode = 'client' | 'server' | 'both';
type Query = Record<string, unknown>;

type RedirectTarget = string | { path: string; query: Record<string, string> };

// Pages that make sense on a client-only install. Anything else is a
// server page and goes to /client, including /onboarding: its wizard
// installs snapserver and adds a stream, which a client-only install has
// no use for. Setup sends every new install there.
const CLIENT_MODE_PATHS = new Set(['/client', '/logs', '/security']);

function isClientRoute(path: string, query: Query): boolean {
  return path.startsWith('/client') || (path === '/logs' && query.filter === 'snapclient');
}

export function isClientView(mode: SnapcastMode, path: string, query: Query): boolean {
  return mode === 'client' || isClientRoute(path, query);
}

/**
 * Where a client-only install should go instead of `path`, or null to stay.
 * Only authenticated app pages are passed in (the router guard skips
 * /login, /setup and the dev pages).
 */
export function clientModeRedirect(
  mode: SnapcastMode,
  path: string,
  query: Query,
): RedirectTarget | null {
  if (mode !== 'client') return null;
  if (path === '/logs') return query.filter === 'snapclient' ? null : { path: '/logs', query: { filter: 'snapclient' } };
  if (CLIENT_MODE_PATHS.has(path) || path.startsWith('/client')) return null;
  return '/client';
}
