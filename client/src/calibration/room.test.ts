import { describe, it, expect } from 'vitest';
import { addSpeaker, inventory, loadPlan, newRoom, validPlan } from './room';

describe('Room plans', () => {
  it('keeps eight independent speaker locations and the equipment for each output', () => {
    const room = newRoom('Sala');
    for (const size of [6, 4]) {
      room.zones.push({ id: 'zone-' + size, selected: true, speakers: [] });
      const zone = room.zones.at(-1)!;
      addSpeaker(room, zone, zone.id + '-0');
      const first = zone.speakers[0]!;
      first.model = 'QSC AC-S' + size + 'T';
      first.diameter = size;
      first.z = 2.15;
      for (let i = 1; i < 4; i++) addSpeaker(room, zone, zone.id + '-' + i, first);
      expect(inventory(zone, '')).toBe('4 × ' + first.model + ' · ' + size + '″');
    }
    const saved = loadPlan(JSON.stringify(room));
    const speakers = saved.zones.flatMap((z) => z.speakers);
    expect(new Set(speakers.map((p) => [p.x, p.y].join(','))).size).toBe(8);
    expect(speakers.every((p) => p.z === 2.15)).toBe(true);
    speakers[0]!.model = 'Other';
    expect(speakers[1]!.model).toBe('QSC AC-S6T');
    speakers[2]!.z = 3;
    expect(validPlan(saved)).toBe(false);
  });

  it('turns a single-coordinate draft into a speaker in the same position', () => {
    const position = { x: 1.2, y: 2, z: 2.5 };
    const room = loadPlan(JSON.stringify({ ...newRoom('A'), zones: [{ id: 'a', ...position }] }));
    expect(room.zones[0]!.speakers[0]).toMatchObject(position);
    expect(room.zones[0]!.selected).toBe(true);
  });
});
