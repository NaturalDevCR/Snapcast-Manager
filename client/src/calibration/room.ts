import type { CalibrationRoom, RoomSpeaker, RoomZone, RoomPosition } from '@shared/roomCalibration';
import { validProfiles } from './profiles';

export const dimensions = ['width', 'length', 'height'] as const;
export const axes = ['x', 'y', 'z'] as const;
export const surfaces = ['north', 'south', 'west', 'east', 'floor', 'ceiling'] as const;
export const materials = ['wood', 'glass', 'plaster', 'concrete', 'fabric', 'carpet', 'tile'];
export const colors = [
  '#6247cb',
  '#be5b17',
  '#2067bc',
  '#b33677',
  '#59770c',
  '#9d3e34',
  '#3b6284',
  '#795a39',
];

export function newRoom(name: string): CalibrationRoom {
  return {
    id: 'main',
    name,
    width: 5,
    length: 6,
    height: 2.6,
    materials: {
      north: 'plaster',
      south: 'plaster',
      west: 'plaster',
      east: 'plaster',
      floor: 'wood',
      ceiling: 'plaster',
    },
    zones: [],
    listeners: [{ id: 'mic1', name: '', x: 2.5, y: 4, z: 1.2 }],
  };
}

// Older drafts placed the whole output at a single coordinate.
export function loadPlan(raw: string): CalibrationRoom {
  const room: CalibrationRoom = JSON.parse(raw);
  if (
    !Array.isArray(room.zones) ||
    !Array.isArray(room.listeners) ||
    !room.listeners.length ||
    !surfaces.every((side) => materials.includes(room.materials[side]))
  )
    throw Error('invalid');
  for (const zone of room.zones) {
    if (!zone.speakers) {
      const { x, y, z } = zone as RoomZone & RoomPosition;
      zone.speakers = [{ id: 'speaker-' + zone.id, model: '', diameter: null, x, y, z }];
      zone.selected = true;
    }
    if (
      !Array.isArray(zone.speakers) ||
      !zone.speakers.length ||
      zone.speakers.some((p) => typeof p.model !== 'string')
    )
      throw Error('invalid');
  }
  if (!validPlan(room)) throw Error('invalid');
  return room;
}

export function validPlan(room: CalibrationRoom) {
  const speakers = room.zones.flatMap((zone) => zone.speakers);
  const points = [...speakers, ...room.listeners];
  return (
    validProfiles(room) &&
    speakers.every(
      (s) =>
        s.diameter === null || (Number.isFinite(s.diameter) && s.diameter > 0 && s.diameter <= 100),
    ) &&
    dimensions.every((key, i) => {
      const max = room[key];
      const axis = axes[i]!;
      return (
        Number.isFinite(max) &&
        max >= 1 &&
        max <= 100 &&
        points.every((p) => Number.isFinite(p[axis]) && p[axis] >= 0 && p[axis] <= max)
      );
    })
  );
}

// Copy the equipment, never the location. Pick a free mounting point so the
// markers are selectable immediately, including when adding a second zone.
export function addSpeaker(room: CalibrationRoom, zone: RoomZone, id: string, copy?: RoomSpeaker) {
  const occupied = [...room.zones.flatMap((z) => z.speakers), ...room.listeners];
  let x = room.width / 2;
  let y = room.length / 2;
  const columns = Math.max(4, Math.ceil(Math.sqrt(occupied.length + 1)));
  for (let i = 0; i <= occupied.length; i++) {
    x = +((((i % columns) + 0.5) * room.width) / columns).toFixed(2);
    y = +(((Math.floor(i / columns) + 0.5) * room.length) / columns).toFixed(2);
    if (!occupied.some((p) => p.x === x && p.y === y)) break;
  }
  zone.speakers.push({
    id,
    x,
    y,
    z: copy?.z ?? Math.min(room.height, 2),
    model: copy?.model ?? '',
    diameter: copy?.diameter ?? null,
  });
}

export function inventory(zone: RoomZone, unnamed: string) {
  const counts = new Map<string, number>();
  for (const speaker of zone.speakers) {
    const model =
      (speaker.model.trim() || unnamed) + (speaker.diameter ? ' · ' + speaker.diameter + '″' : '');
    counts.set(model, (counts.get(model) ?? 0) + 1);
  }
  return [...counts].map(([model, count]) => count + ' × ' + model).join(' / ');
}
