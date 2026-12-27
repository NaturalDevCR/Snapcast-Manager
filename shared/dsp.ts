// CamillaDSP request/response shapes, shared between server/src/dsp/*,
// server/src/services/dsp.ts, server/src/routes/dsp.ts and
// client/src/stores/dsp.ts. Types only: see shared/tsconfig.json for why
// nothing here may carry runtime code. The DSP logic itself (config
// generation, response math, REW parsing) lives in server/src/dsp/.

export type EqBandType = 'peaking' | 'lowshelf' | 'highshelf' | 'lowpass' | 'highpass' | 'notch' | 'allpass';

export interface EqBand {
  /** Client-generated stable id, used as the list key and drag handle id. */
  id: string;
  enabled: boolean;
  type: EqBandType;
  /** Hz */
  freq: number;
  /** dB. Ignored by lowpass, highpass, notch and allpass. */
  gain: number;
  q: number;
}

export type CrossoverOrder = 2 | 4 | 8;

export interface CrossoverSide {
  enabled: boolean;
  /** Hz */
  freq: number;
  /** Linkwitz-Riley order. */
  order: CrossoverOrder;
}

export interface ChannelSettings {
  trimDb: number;
  delayMs: number;
  invert: boolean;
  mute: boolean;
}

export type ChannelMode = 'stereo' | 'mono' | 'left' | 'right' | 'swap';
export type DspSamplerate = 44100 | 48000 | 96000;
export type DspChunksize = 512 | 1024 | 2048;

export interface DspSettings {
  channelMode: ChannelMode;
  preampMode: 'auto' | 'manual';
  /** dB, used when preampMode is 'manual'. */
  preampDb: number;
  /** At most 20 bands, applied to both channels. */
  eq: EqBand[];
  crossover: { highpass: CrossoverSide; lowpass: CrossoverSide };
  /** [left, right] */
  channels: [ChannelSettings, ChannelSettings];
  limiter: { enabled: boolean; clipLimitDb: number; softClip: boolean };
  samplerate: DspSamplerate;
  /** Latency profile: 512 low, 1024 balanced, 2048 safe. */
  chunksize: DspChunksize;
  /** Manual latency fine-tune added to the computed figure, -100..500 ms. */
  latencyOffsetMs: number;
}

/** What a preset stores: the sound, not the zone's hardware settings. */
export type DspPresetSettings = Omit<DspSettings, 'samplerate' | 'chunksize' | 'latencyOffsetMs'>;

export interface DspPreset {
  id: string;
  name: string;
  settings: DspPresetSettings;
  createdAt: string;
}

/** GET/PUT /api/dsp/instances/:id */
export interface DspInstanceView {
  instanceId: string;
  instanceName: string;
  enabled: boolean;
  settings: DspSettings;
  /** snd-aloop substream, null while disabled. */
  subdevice: number | null;
  /** WebSocket port, null while disabled. */
  port: number | null;
  /** Total latency passed to snapclient (computed + offset), ms. */
  latencyMs: number;
  /** systemd ActiveState of the DSP unit, 'inactive' while disabled. */
  unitStatus: string;
  /** Auto preamp CamillaDSP is using (or would use), dB. */
  autoPreampDb: number;
}

export interface UpdateDspInput {
  enabled: boolean;
  settings: DspSettings;
}

/** GET /api/dsp/instances/:id/live */
export interface DspLiveState {
  running: boolean;
  /** CamillaDSP processing state (Running, Paused, Inactive, Starting, Stalled). */
  state: string | null;
  volumeDb: number | null;
  mute: boolean | null;
  processingLoad: number | null;
  clippedSamples: number | null;
}

/** One `levels` SSE event from /api/dsp/instances/:id/levels (dBFS per channel). */
export interface DspLevels {
  capturePeak: number[];
  captureRms: number[];
  playbackPeak: number[];
  playbackRms: number[];
}

export type DspActionName = 'start' | 'stop' | 'restart';

/** GET /api/dsp/status */
export interface DspStatus {
  installed: boolean;
  version: string | null;
  /** Newest CamillaDSP 4.x release on GitHub, null when it could not be fetched. */
  latestVersion: string | null;
  updateAvailable: boolean;
  /** Release asset suffix for this host, null when the architecture is unsupported. */
  arch: string | null;
  loopbackLoaded: boolean;
  loopbackConfigured: boolean;
  /** Number of instances with DSP enabled. */
  enabledCount: number;
  maxInstances: number;
}

export interface ResponsePoint {
  /** Hz */
  f: number;
  /** dB */
  db: number;
}

/** POST /api/dsp/response */
export interface ResponseResult {
  points: ResponsePoint[];
  /** Highest point of the curve, dB. */
  peakDb: number;
  autoPreampDb: number;
}

/** POST /api/dsp/import/rew */
export interface RewImportResult {
  bands: EqBand[];
  /** Set when the file had a `Preamp:` line. */
  preampDb?: number;
  warnings: string[];
}
