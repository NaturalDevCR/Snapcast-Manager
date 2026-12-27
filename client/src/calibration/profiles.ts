import type { CalibrationRoom, SpeakerProfile } from '@shared/roomCalibration';

// Frequency range at −10 dB and sensitivity in dB SPL at 2.83 V / 1 m.
// https://www.qsys.com/products-solutions/loudspeakers/installed/passive/surface-mount/acousticcoverage-series/
export const catalog: readonly SpeakerProfile[] = [
  { model: 'QSC AC-S6T', lowHz: 60, highHz: 20000, sensitivity: 88 },
  { model: 'QSC AC-S4T', lowHz: 70, highHz: 20000, sensitivity: 85 },
];
export const profileFields = ['lowHz', 'highHz', 'sensitivity'] as const;
type Field = (typeof profileFields)[number];

function key(model: string) {
  const name = model.trim().replace(/\s+/g, ' ').toUpperCase();
  const match = /^(?:Q(?:SC|[- ]?SYS)\s*)?(AC[- ]?S[46]T)(?:[- ](?:WH|BK))?$/.exec(name);
  return match ? 'QSC ' + match[1]!.replace(/^AC[- ]?/, 'AC-') : name;
}

export function profileFor(room: CalibrationRoom, model: string): SpeakerProfile {
  const name = key(model);
  const defaults = catalog.find((p) => p.model === name);
  const custom = room.profiles?.find((p) => key(p.model) === name);
  return { model, ...defaults, ...custom };
}

export function setProfileValue(
  room: CalibrationRoom,
  model: string,
  field: Field,
  value: number | null,
) {
  const name = key(model);
  if (!name) return;
  room.profiles ??= [];
  const profiles = room.profiles;
  let custom = profiles.find((p) => key(p.model) === name);
  if (!custom) {
    profiles.push({ model: model.trim() });
    custom = profiles.at(-1)!;
  }
  if (value === null) delete custom[field];
  else custom[field] = value;
  if (profileFields.every((k) => custom[k] === undefined))
    profiles.splice(profiles.indexOf(custom), 1);
}

export function validProfiles(room: CalibrationRoom) {
  return (
    room.profiles === undefined ||
    (Array.isArray(room.profiles) &&
      room.profiles.every((p) => {
        if (!p || typeof p.model !== 'string' || !p.model.trim()) return false;
        const { lowHz, highHz, sensitivity } = profileFor(room, p.model);
        return (
          [lowHz, highHz].every(
            (v) => v === undefined || (Number.isFinite(v) && v > 0 && v <= 100000),
          ) &&
          (sensitivity === undefined ||
            (Number.isFinite(sensitivity) && sensitivity > 0 && sensitivity <= 160)) &&
          (lowHz === undefined || highHz === undefined || lowHz < highHz)
        );
      }))
  );
}
