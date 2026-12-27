export interface RoomPosition {
  x: number;
  y: number;
  z: number;
}

export interface RoomListener extends RoomPosition {
  id: string;
  name: string;
}

export interface RoomSpeaker extends RoomPosition {
  id: string;
  model: string;
  diameter: number | null;
}

export interface RoomZone {
  id: string;
  selected: boolean;
  subwoofer?: boolean;
  speakers: RoomSpeaker[];
}

/** Optional datasheet values shared by all instances of a model in this room. */
export interface SpeakerProfile {
  model: string;
  lowHz?: number;
  highHz?: number;
  sensitivity?: number;
}

export type RoomSurface = 'north' | 'south' | 'east' | 'west' | 'floor' | 'ceiling';

export interface CalibrationRoom {
  id: string;
  name: string;
  width: number;
  length: number;
  height: number;
  materials: Record<RoomSurface, string>;
  profiles?: SpeakerProfile[];
  zones: RoomZone[];
  listeners: RoomListener[];
}

export interface CalibrationSweep {
  sampleRate: number;
  reference: string;
  timing?: { marker: string; sweepOffset: number; markerSpacing: number };
}

export interface AlignmentChange {
  delayMs: number;
  flip: boolean;
  allpass?: { freq: number; q: number; id: string };
}
