import mdns from 'multicast-dns';
import { createSocket, type Socket } from 'node:dgram';
import { isIPv4 } from 'node:net';
import os from 'node:os';
import { setTimeout as wait } from 'node:timers/promises';
import type { ManagerAnnouncement, ManagerMode } from '@shared/managerDiscovery';
import { logger } from './logger';

const service = '_snapmanager._tcp.local';
const log = logger.child({ component: 'manager-discovery' });

export function lanIp(ip: string) {
  if (!isIPv4(ip)) return false;
  const [a, b] = ip.split('.').map(Number);
  return (
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254)
  );
}
function interfaces() {
  return Object.values(os.networkInterfaces())
    .flatMap((rows) => rows ?? [])
    .filter((row) => !row.internal && lanIp(row.address));
}
const label = (name: string) =>
  name
    .split('.')[0]
    .replace(/[^a-zA-Z0-9_-]/g, '-')
    .slice(0, 48) || 'manager';
export function announcement(
  host: string,
  port: number,
  mode: ManagerMode,
  ips: string[],
): mdns.ResponseOutgoingPacket {
  const name = label(host);
  const instance = name + '.' + service;
  const target = name + '.local';
  const ttl = 15;
  return {
    answers: [{ name: service, type: 'PTR', data: instance, ttl }],
    additionals: [
      { name: instance, type: 'SRV', data: { port, target, priority: 0, weight: 0 }, ttl },
      { name: instance, type: 'TXT', data: ['v=1', 'tls=1', 'mode=' + mode], ttl },
      ...ips.map((ip) => ({ name: target, type: 'A' as const, data: ip, ttl })),
    ],
  };
}

// LAN announcements are hints only. Use the sender IP, never a URL or
// arbitrary target from the packet. No outbound HTTP or credential exchange.
export function parseManager(
  packet: mdns.ResponseOutgoingPacket,
  ip: string,
): ManagerAnnouncement | null {
  if (!lanIp(ip)) return null;
  const records = [...packet.answers, ...(packet.additionals ?? [])];
  const ptr = packet.answers.find((r) => r.name === service && r.type === 'PTR');
  if (ptr?.type !== 'PTR' || !ptr.ttl || !ptr.data.endsWith('.' + service)) return null;
  const name = ptr.data.slice(0, -service.length - 1);
  if (!/^[a-zA-Z0-9_-]{1,48}$/.test(name)) return null;
  const srv = records.find((r) => r.name === ptr.data && r.type === 'SRV');
  const txt = records.find((r) => r.name === ptr.data && r.type === 'TXT');
  if (srv?.type !== 'SRV' || txt?.type !== 'TXT' || !Array.isArray(txt.data)) return null;
  const { port, target } = srv.data;
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || target !== name + '.local')
    return null;
  if (!records.some((r) => r.type === 'A' && r.name === target && r.data === ip)) return null;
  const values = txt.data.map(String);
  if (!values.includes('v=1') || !values.includes('tls=1')) return null;
  const mode = values.find((v) => v.startsWith('mode='))?.slice(5);
  if (mode !== 'server' && mode !== 'client' && mode !== 'both') return null;
  return { ip, name, port, mode };
}

function sameNetwork(ip: string, addr: string, mask: string) {
  const parts = ip.split('.').map(Number);
  const local = addr.split('.').map(Number);
  return mask
    .split('.')
    .every((octet, i) => (parts[i] & Number(octet)) === (local[i] & Number(octet)));
}

export class ManagerDiscovery {
  private transport?: Socket;
  private socket?: mdns.MulticastDNS;
  private ready = false;
  private pending?: Promise<ManagerAnnouncement[]>;
  private lastReply = 0;
  constructor(
    private readonly https: () => { enabled: boolean; port: number },
    private readonly mode: ManagerMode,
  ) {}
  start() {
    if (process.env.SNAPMANAGER_DISCOVERY === '0' || this.socket) return;
    try {
      this.transport = createSocket({ type: 'udp4', reuseAddr: true });
      const socket = mdns({ socket: this.transport });
      this.socket = socket;
      socket.on('error', (err) => {
        this.ready = false;
        log.warn({ err }, 'Local manager discovery unavailable');
      });
      socket.on('ready', () => {
        this.ready = true;
      });
      socket.on('query', (q, from) => {
        if (
          !q.questions.some((r) => r.name === service && r.type === 'PTR') ||
          from.port !== 5353 ||
          !lanIp(from.address)
        )
          return;
        const now = Date.now();
        const tls = this.https();
        if (!tls.enabled || now - this.lastReply < 200) return;
        const lan = interfaces().find((i) => sameNetwork(from.address, i.address, i.netmask));
        if (!lan || !this.selectInterface(lan.address)) return;
        this.lastReply = now;
        socket.respond(announcement(os.hostname(), tls.port, this.mode, [lan.address]));
      });
    } catch (err) {
      log.warn({ err }, 'Local manager discovery unavailable');
    }
  }
  private selectInterface(ip: string) {
    if (!this.transport) return false;
    try {
      this.transport.setMulticastInterface(ip);
      return true;
    } catch {
      return false;
    }
  }
  async list() {
    const local = interfaces().map((i) => i.address);
    const socket = this.socket;
    const available = !!socket && this.ready && local.length > 0;
    if (!socket || !available) return { available: false, local, managers: [] };
    if (!this.pending) {
      this.pending = this.query(socket, local).finally(() => {
        this.pending = undefined;
      });
    }
    return { available, local, managers: await this.pending };
  }
  private async query(socket: mdns.MulticastDNS, local: string[]) {
    const found = new Map<string, ManagerAnnouncement>();
    const lans = interfaces();
    const collect = (packet: mdns.ResponsePacket, from: { address: string; port: number }) => {
      if (from.port !== 5353 || local.includes(from.address) || found.size >= 64) return;
      if (
        !lanIp(from.address) ||
        !lans.some((i) => sameNetwork(from.address, i.address, i.netmask))
      )
        return;
      const manager = parseManager(packet, from.address);
      if (manager) found.set(manager.ip + ':' + manager.port, manager);
    };
    socket.on('response', collect);
    try {
      for (const ip of local) if (this.selectInterface(ip)) socket.query(service, 'PTR');
      await wait(550);
      for (const ip of local) if (this.selectInterface(ip)) socket.query(service, 'PTR');
      await wait(650);
      return [...found.values()].sort(
        (a, b) => a.name.localeCompare(b.name) || a.ip.localeCompare(b.ip),
      );
    } finally {
      socket.removeListener('response', collect);
    }
  }
  stop() {
    this.ready = false;
    this.transport = undefined;
    this.socket?.destroy();
    this.socket = undefined;
  }
}
