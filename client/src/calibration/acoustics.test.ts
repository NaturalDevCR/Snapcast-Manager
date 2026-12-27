import { describe, expect, it } from 'vitest';
import { newRoom, loadPlan, validPlan, addSpeaker, surfaces } from './room';
import { profileFor, setProfileValue } from './profiles';
import { roomEstimate, zoneEnergy } from './acoustics';
import { propose, frequencies } from './response';
import { managerOrigin } from './link';
import { sweepRequest } from './measure';

function fixture() {
  const room = newRoom('Sala');
  room.zones.push({ id: 'main', selected: true, speakers: [] });
  const zone = room.zones[0]!;
  addSpeaker(room, zone, 'one');
  const speaker = zone.speakers[0]!;
  speaker.model = 'QSC AC-S6T';
  const cross = {
    highpass: { enabled: false, freq: 80, order: 4 as const },
    lowpass: { enabled: false, freq: 80, order: 4 as const },
  };
  const output = () => zoneEnergy(room, zone, room.listeners, cross);
  const estimate = () => roomEstimate([output()]);
  const cuts = (hz: number) =>
    propose([frequencies.map((f) => (f === hz ? 7 : 0))], undefined, 48000, estimate())!.bands;
  return { room, zone, speaker, cross, output, estimate, cuts };
}

describe('Using room estimates for measured peaks', () => {
  it('shares model overrides, restores factory defaults and checks ranges', () => {
    const { room } = fixture();
    setProfileValue(room, 'ac-s6t', 'lowHz', 75);
    const loaded = loadPlan(JSON.stringify(room));
    expect(profileFor(loaded, 'QSC AC-S6T-WH')).toMatchObject({ lowHz: 75, sensitivity: 88 });
    setProfileValue(loaded, 'QSC AC-S6T', 'lowHz', null);
    expect(profileFor(loaded, 'AC-S6T').lowHz).toBe(60);
    setProfileValue(loaded, 'Sub', 'highHz', 120);
    setProfileValue(loaded, 'sub', 'lowHz', 150);
    expect(validPlan(loaded)).toBe(false);
    expect(() => loadPlan(JSON.stringify(loaded))).toThrow();
  });
  it('respects datasheets, active DSP crossovers and user-supplied sub limits', () => {
    const { room, speaker, cross, cuts } = fixture();
    expect(cuts(64)).toHaveLength(1);
    speaker.model = 'QSC AC-S4T';
    expect(cuts(64)).toHaveLength(0);
    speaker.model = 'Unknown';
    cross.highpass.enabled = true;
    expect(cuts(64)).toHaveLength(0);
    cross.highpass.enabled = false;
    cross.lowpass.enabled = true;
    expect(cuts(128)).toHaveLength(0);
    expect(cuts(64)).toHaveLength(1);
    setProfileValue(room, 'Unknown', 'highHz', 60);
    expect(cuts(64)).toHaveLength(0);
  });
  it('responds to all surface finishes, speaker and microphone coordinates without inventing peaks', () => {
    const { room, speaker, estimate, cuts } = fixture();
    const original = estimate();
    const gain = cuts(256)[0]!.gain;
    for (const face of surfaces) {
      const originalFinish = room.materials[face];
      room.materials[face] = 'fabric';
      expect(estimate()).not.toEqual(original);
      room.materials[face] = originalFinish;
    }
    for (const face of surfaces) room.materials[face] = 'fabric';
    const soft = estimate();
    expect(cuts(256)[0]!.gain).not.toBe(gain);
    speaker.z = 0.5;
    const moved = estimate();
    expect(moved).not.toEqual(soft);
    Object.assign(room.listeners[0]!, speaker);
    expect(estimate()).not.toEqual(moved);
    expect(estimate().every((v) => v === null || Number.isFinite(v))).toBe(true);
    expect(cuts(0)).toHaveLength(0);
  });
  it('weights different speaker positions by sensitivity and restricts shared filters to overlap', () => {
    const { room, zone, output, estimate, cross } = fixture();
    addSpeaker(room, zone, 'two');
    zone.speakers[1]!.model = 'AC-S4T';
    const original = estimate();
    setProfileValue(room, 'AC-S4T', 'sensitivity', 96);
    expect(estimate()).not.toEqual(original);
    cross.highpass.enabled = true;
    const mains = output();
    cross.highpass.enabled = false;
    cross.lowpass.enabled = true;
    cross.lowpass.freq = 75;
    const sub = output();
    expect(roomEstimate([mains, sub], true).every((v) => v === null)).toBe(true);
    expect(roomEstimate([mains, sub]).some((v) => v !== null)).toBe(true);
  });
});

describe('Linked calibration', () => {
  it('keeps peer client IDs distinct from local instance IDs', () => {
    const peer = new Map([['peer:example/main', 'client#2']]);
    const ids = ['main', 'peer:example/main'];
    expect(sweepRequest(ids, peer, ids[1])).toEqual({
      zones: ['main'],
      remote: ['client#2'],
      remoteSolo: 'client#2',
    });
    expect(sweepRequest(ids, peer, ids[0])).toEqual({
      zones: ['main'],
      remote: ['client#2'],
      solo: 'main',
    });
    expect(sweepRequest(ids.slice(1), peer)).toEqual({ zones: [], remote: ['client#2'] });
  });
  it('accepts HTTPS origins and excludes credentials and non-local insecure URLs', () => {
    expect(managerOrigin('https://subs.example.org/client')).toBe('https://subs.example.org');
    for (const input of [
      'http://subs.example.org',
      'https://admin@subs.example.org',
      location.origin,
      'file:///tmp',
    ]) {
      expect(() => managerOrigin(input)).toThrow();
    }
  });
});
