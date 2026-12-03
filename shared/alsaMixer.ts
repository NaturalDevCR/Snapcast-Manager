// Shared types for the ALSA mixer page (GET/PUT /api/alsa-mixer).
// See docs/superpowers/specs/2026-12-03-alsa-mixer-design.md.

export interface MixerCard {
  number: number;
  id: string;
  name: string;
  /** By-path label (`USB 1.2`, `PCI 00:0e.0`) so identical DACs can be told apart. */
  port: string | null;
}

export interface MixerChannel {
  name: string;
  value: number;
  percent: number;
  db: number | null;
}

export interface MixerControl {
  name: string;
  index: number;
  volume: { min: number; max: number; channels: MixerChannel[] } | null;
  switch: { channels: { name: string; on: boolean }[] } | null;
  enumeration: { items: string[]; current: string } | null;
}

/** Body of PUT /api/alsa-mixer/cards/:cardId/controls. Exactly one change. */
export type MixerChange =
  | { name: string; index: number; percent: number }
  | { name: string; index: number; percents: number[] }
  | { name: string; index: number; on: boolean }
  | { name: string; index: number; item: string };
