import type { CalibrationRoom, RoomPosition, RoomZone } from '@shared/roomCalibration';
import type { DspSettings } from '@shared/dsp';
import { profileFor } from './profiles';
import { surfaces } from './room';
import { frequencies } from './response';

// Representative energy absorption at 125, 250 and 500 Hz. The construction
// behind a finish is unknown, so hold the first octave constant below 125 Hz.
// https://pyroomacoustics.readthedocs.io/en/latest/pyroomacoustics.materials.database.html
const absorption: Record<string, [number, number, number]> = {
  wood: [0.18, 0.12, 0.1],
  glass: [0.1, 0.05, 0.04],
  plaster: [0.15, 0.1, 0.06],
  concrete: [0.02, 0.03, 0.03],
  fabric: [0.1, 0.38, 0.63],
  carpet: [0.07, 0.31, 0.49],
  tile: [0.01, 0.01, 0.01],
};

function reflection(material: string, hz: number) {
  const alpha = absorption[material]!;
  const octave = Math.max(0, Math.min(2, Math.log2(hz / 125)));
  const i = Math.min(1, Math.floor(octave));
  return Math.sqrt(1 - (alpha[i]! + (alpha[i + 1]! - alpha[i]!) * (octave - i)));
}

// First-order image sources. Coordinates start at the northwest floor corner.
function paths(room: CalibrationRoom, source: RoomPosition, mic: RoomPosition) {
  const { x, y, z } = source;
  const distance = (a: number, b: number, c: number) =>
    Math.max(0.25, Math.hypot(a - mic.x, b - mic.y, c - mic.z));
  const direct = distance(x, y, z);
  const mirrors = {
    north: distance(x, -y, z),
    south: distance(x, 2 * room.length - y, z),
    west: distance(-x, y, z),
    east: distance(2 * room.width - x, y, z),
    floor: distance(x, y, -z),
    ceiling: distance(x, y, 2 * room.height - z),
  };
  return {
    direct: 1 / direct,
    echoes: surfaces.map((side) => ({
      material: room.materials[side],
      amplitude: 1 / mirrors[side],
      phasePerHz: (2 * Math.PI * (mirrors[side] - direct)) / 343,
    })),
  };
}

export interface Energy {
  direct: number;
  total: number;
}

export function zoneEnergy(
  room: CalibrationRoom,
  zone: RoomZone,
  listeners: RoomPosition[],
  crossover: DspSettings['crossover'],
) {
  const { highpass, lowpass } = crossover;
  const energy = frequencies.map(() => ({ direct: 0, total: 0 }));
  for (const speaker of zone.speakers) {
    const spec = profileFor(room, speaker.model);
    const low = Math.max(spec.lowHz ?? 0, highpass.enabled ? highpass.freq : 0);
    const high = Math.min(spec.highHz ?? Infinity, lowpass.enabled ? lowpass.freq : Infinity);
    // Equal drive. Unknown sensitivities use the reference weight of one.
    const weight = 10 ** (((spec.sensitivity ?? 85) - 85) / 10);
    for (const mic of listeners) {
      const { direct, echoes } = paths(room, speaker, mic);
      frequencies.forEach((hz, i) => {
        // The proposed CamillaDSP centre frequency is rounded to whole Hz.
        if (Math.round(hz) < low || Math.round(hz) > high) return;
        let real = direct,
          imag = 0;
        for (const echo of echoes) {
          const amplitude = echo.amplitude * reflection(echo.material, hz);
          const phase = echo.phasePerHz * hz;
          real += amplitude * Math.cos(phase);
          imag += amplitude * Math.sin(phase);
        }
        // Sum pressure for a single path family, power across seats and
        // speakers because their relative electrical phase is unknown.
        energy[i]!.direct += weight * direct ** 2;
        energy[i]!.total += weight * (real ** 2 + imag ** 2);
      });
    }
  }
  return energy;
}

// Shared EQ requires support from every participating output. A joint
// measurement used to verify individual cuts includes their entire union.
export function roomEstimate(outputs: Energy[][], shared = false) {
  return frequencies.map((_, i) => {
    let direct = 0,
      total = 0;
    for (const output of outputs) {
      const bin = output[i]!;
      if (shared && !bin.direct) return null;
      direct += bin.direct;
      total += bin.total;
    }
    return direct ? total / direct : null;
  });
}
