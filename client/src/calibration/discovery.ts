import type { ManagerDirectory } from '@shared/managerDiscovery';

export interface ManagerChoice {
  name: string;
  origin: string;
  detected: boolean;
  matched: boolean;
}

function privateIp(host: string) {
  const parts = host.split('.');
  if (parts.length !== 4 || !parts.every((p) => /^(0|[1-9]\d{0,2})$/.test(p) && Number(p) <= 255))
    return false;
  const [a, b] = parts.map(Number);
  return (
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254)
  );
}

// Hints never trigger network requests, navigation, or sign-in by themselves.
export function choices(
  directory: ManagerDirectory,
  hosts: string[],
  playback: boolean,
  here: string,
): ManagerChoice[] {
  const local = new Set([...directory.local, here, 'localhost', '127.0.0.1']);
  const known = new Set(
    hosts
      .map((h) => h.trim().toLowerCase())
      .filter(
        (h) =>
          !local.has(h) &&
          (privateIp(h) || (playback && /^[a-z][a-z0-9_-]{0,62}(\.local)?$/.test(h))),
      ),
  );
  const items: ManagerChoice[] = [];
  for (const manager of directory.managers) {
    const { ip, port, name, mode } = manager;
    if (local.has(ip) || !privateIp(ip) || !Number.isInteger(port) || port < 1024 || port > 65535)
      continue;
    const aliases = [ip, name.toLowerCase(), name.toLowerCase() + '.local'];
    const matched = aliases.some((h) => known.has(h));
    if (!matched && (playback ? mode === 'client' : mode === 'server')) continue;
    items.push({ name, origin: 'https://' + ip + ':' + port, detected: true, matched });
    for (const alias of aliases) known.delete(alias);
  }
  for (const host of known) {
    items.push({ name: host, origin: 'https://' + host + ':3443', detected: false, matched: true });
  }
  return items.sort(
    (a, b) => Number(b.matched) - Number(a.matched) || Number(b.detected) - Number(a.detected),
  );
}

export function recommendation(items: ManagerChoice[]) {
  const matching = items.filter((item) => item.matched);
  if (matching.length === 1) return matching[0]!.origin;
  return items.length === 1 ? items[0]!.origin : '';
}
