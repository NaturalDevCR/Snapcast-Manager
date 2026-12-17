// Task 23: request/response shapes for /api/snapclient-instances, shared
// between server/src/routes/snapclientInstances.ts (+ its Zod schemas in
// server/src/schemas/snapclientInstances.ts) and
// client/src/stores/snapclientInstances.ts. Mirrors
// server/src/services/snapclientInstances.ts's own `SnapclientInstance` /
// `AudioDevice` interfaces -- see shared/pipeSources.ts's
// header comment for why this is a separate copy rather than importing the
// service's.

/**
 * How an instance feeds its DAC. `stereo`: unchanged. `mono`: L+R on both
 * channels, for a cable that only carries one of them (3.5 mm to a mono
 * 1/4" plug). `balanced`: mono on the left and the same signal inverted on
 * the right, for a TRS/XLR cable into a balanced input.
 */
export type OutputMode = 'stereo' | 'mono' | 'balanced';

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
  /** Free text about the zone (cabling, amplifier input). */
  notes: string;
  outputMode: OutputMode;
  /** DSP stage (services/dsp.ts): added by GET /api/snapclient-instances. */
  dsp?: SnapclientDspSummary;
}

export interface SnapclientDspSummary {
  enabled: boolean;
  /** systemd ActiveState of the DSP unit, 'disabled' when DSP is off. */
  status: string;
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

/**
 * A USB audio device with no ALSA card, so it cannot be picked as an
 * output. `no-plug`: an adapter that only exposes audio while something is
 * in its jack (Apple USB-C to 3.5 mm). `no-driver`: it has audio
 * interfaces but snd-usb-audio did not claim them.
 */
export interface SilentUsbAudio {
  port: string;
  product: string;
  reason: 'no-plug' | 'no-driver';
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
  notes?: string;
  outputMode?: OutputMode;
}

/** Request body for POST /api/snapclient-instances/outputs/tone. */
export interface TestOutputToneInput {
  outputPath: string;
  outputDev: number;
  /** Plays the tone the way the instance would; defaults to stereo. */
  outputMode?: OutputMode;
}

/** Response of the tone endpoints. */
export interface ToneResult {
  pcm: string;
}

/** Request body for PUT /api/snapclient-instances/:id -- a partial update. */
export type UpdateSnapclientInstanceInput = Partial<CreateSnapclientInstanceInput>;

/** Request params for POST /api/snapclient-instances/:id/:action. */
export interface ControlSnapclientInstanceParams {
  id: string;
  action: SnapclientControlAction;
}

/** As returned by GET /api/snapclient-instances/diagnostics (read-only). */
export type ZoneState = 'playing' | 'idle' | 'stopped' | 'missing' | 'unverifiable';

export type ZoneWarning =
  | { kind: 'shared-pcm'; pcm: string; others: { id: string; name: string }[] }
  | { kind: 'foreign-holder'; pid: number; process: string | null; instanceName: string | null }
  | { kind: 'duplicate-client'; hostId: string; instanceNum: number; server: string; others: { id: string; name: string }[] };

export interface ZoneDiagnosis {
  id: string;
  name: string;
  savedOutput: string;
  outputPort: string | null;
  outputDev: number | null;
  pcm: string | null;
  serviceState: string;
  snapclientPid: number | null;
  holder: { pid: number | null; process: string | null; instanceId: string | null; instanceName: string | null } | null;
  stream: { format: string | null; rate: number | null; channels: number | null } | null;
  state: ZoneState;
  warnings: ZoneWarning[];
}
