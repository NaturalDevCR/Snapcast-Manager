export type ManagerMode = 'server' | 'client' | 'both';
export interface ManagerAnnouncement {
  name: string;
  ip: string;
  port: number;
  mode: ManagerMode;
}
export interface ManagerDirectory {
  available: boolean;
  local: string[];
  managers: ManagerAnnouncement[];
  clients: string[];
}
