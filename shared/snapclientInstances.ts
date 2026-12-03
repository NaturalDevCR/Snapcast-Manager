// Task 23: request/response shapes for /api/snapclient-instances, shared
// between server/src/routes/snapclientInstances.ts (+ its Zod schemas in
// server/src/schemas/snapclientInstances.ts) and
// client/src/stores/snapclientInstances.ts. Mirrors
// server/src/services/snapclientInstances.ts's own `SnapclientInstance` /
// `AlsaControl` / `AudioDevice` interfaces -- see shared/pipeSources.ts's
// header comment for why this is a separate copy rather than importing the
// service's.

export type LaunchStatus = 'running' | 'exited' | 'missing' | 'invalid' | 'not-playback' | 'lost';

/** What server/scripts/snapclient-launch.sh wrote on the instance's last start. */
export interface LastStart {
  status: LaunchStatus;
  path: string;
  port: string;
  dev: number | null;
  pcm: string | null;
  at: string | null;
}

export interface SnapclientInstance {
  id: string;
  name: string;
  host: string;
  port: number;
  /** Legacy `hw:CARD=<id>,DEV=<n>`; for physical-port instances the PCM at save time (informational). */
  soundcard: string;
  hostId: string | null;
  instanceNum: number;
  enabled: boolean;
  status: string;
  /** Link name under /dev/snd/by-path, or null for a legacy instance. */
  outputPath: string | null;
  outputDev: number | null;
  /** Short label for outputPath, e.g. "USB 1.2". */
  outputPort: string | null;
  lastStart: LastStart | null;
  /** Card to pass to the ALSA mixer endpoints, or null when the DAC is missing. */
  mixerCard: string | null;
}

/** As returned by GET /api/snapclient-instances/outputs. */
export interface PhysicalOutput {
  path: string;
  port: string;
  cardNumber: number;
  cardId: string;
  cardName: string;
  device: number;
  deviceName: string;
  /** Current hw:<card>,<dev>; changes between boots. */
  pcm: string;
  inUseBy: { id: string; name: string } | null;
}

export interface AlsaControl {
  name: string;
  percent: number;
}

/** As returned by GET /api/snapclient-instances/devices (includes the route's added `inUse`). */
export interface AudioDevice {
  cardNumber: number;
  cardId: string;
  cardName: string;
  device: number;
  deviceName: string;
  hwId: string;
  label: string;
  inUse: boolean;
}

export type SnapclientControlAction = 'start' | 'stop' | 'restart' | 'enable' | 'disable';

/**
 * Request body for POST /api/snapclient-instances, AFTER validation --
 * `host`/`port` are always present (the schema defaults them to
 * '127.0.0.1'/1704 when omitted on the wire; see
 * server/src/schemas/snapclientInstances.ts).
 */
export interface CreateSnapclientInstanceInput {
  name: string;
  host: string;
  port: number;
  hostId?: string;
  /** Legacy name-based output; kept for API clients. The UI always sends outputPath/outputDev. */
  soundcard?: string;
  outputPath?: string;
  outputDev?: number;
  /** Must be true to save a new or changed physical port. */
  confirmedTone?: boolean;
}

/** Request body for POST /api/snapclient-instances/outputs/tone. */
export interface TestOutputToneInput {
  outputPath: string;
  outputDev: number;
}

/** Response of the tone endpoints. */
export interface ToneResult {
  pcm: string;
}

/** Request body for PUT /api/snapclient-instances/:id -- a partial update. */
export type UpdateSnapclientInstanceInput = Partial<CreateSnapclientInstanceInput>;

/** Request body for POST /api/snapclient-instances/alsa/:cardId. */
export interface SetAlsaVolumeInput {
  control: string;
  percent: number;
}

/** Request params for POST /api/snapclient-instances/:id/:action. */
export interface ControlSnapclientInstanceParams {
  id: string;
  action: SnapclientControlAction;
}
