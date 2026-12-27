export const SWEEP_RATE = 48000;
export const CHUNK_MS = 20;
const DURATION_SECONDS = 4;
const START_HZ = 25;
const END_HZ = 450;
// The sweep starts at -30 dBFS peak. Analog gain is set by the operator.
const LEVEL = 10 ** (-30 / 20);

// Both markers play through the same set of outputs, including the mains,
// even when the low-frequency sweep itself is isolated to a subwoofer.
export function makeMarker(): Buffer {
  const duration = 0.12;
  const samples = SWEEP_RATE * duration;
  const marker = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    const t = i / SWEEP_RATE;
    const taper = Math.min(1, t / 0.008, (duration - t) / 0.008);
    const phase = 2 * Math.PI * (700 * t + (1200 * t * t) / duration);
    marker.writeInt16LE(Math.round(32767 * LEVEL * taper * Math.sin(phase)), 2 * i);
  }
  return marker;
}

// Sample offsets from the first marker. Allow for the Snapserver buffer
// before changing mutes, then leave a guard interval for RPC completion.
export const sweepOffset = (5400 * SWEEP_RATE) / 1000;
export const markerSpacing = (14600 * SWEEP_RATE) / 1000;

export function makeSweep(): Buffer {
  const samples = DURATION_SECONDS * SWEEP_RATE;
  const sweep = Buffer.alloc(samples * 2);
  const rate = Math.log(END_HZ / START_HZ) / DURATION_SECONDS;
  for (let i = 0; i < samples; i++) {
    const time = i / SWEEP_RATE;
    const phase = (2 * Math.PI * START_HZ * Math.expm1(rate * time)) / rate;
    const fade = Math.min(1, time / 0.07, (DURATION_SECONDS - time) / 0.07);
    sweep.writeInt16LE(
      Math.round((32767 * LEVEL * Math.sin(phase) * (1 - Math.cos(fade * Math.PI))) / 2),
      i * 2,
    );
  }
  return sweep;
}
