import type { ChirpSpec } from "@beep-beep/protocol";
import { generateChirp } from "./chirp";

/** A reverberant room for test recordings: early reflections plus a decaying diffuse tail. */
export interface RoomOptions {
  /** RT60 of the diffuse tail in ms (time for it to fall 60 dB). Default 400. */
  rt60Ms?: number;
  /**
   * Direct-to-reverberant energy ratio in dB. 0 dB means the echoes carry as much energy as the
   * direct sound, typical at 1-2 m in a furnished room. Default 0.
   */
  drrDb?: number;
  /** Number of discrete early reflections in the first 20 ms. Default 6. */
  earlyReflections?: number;
  /** Seed for the echo pattern. Default 1. */
  seed?: number;
}

export interface RoomChirp {
  /** Fractional sample index where the direct sound of the Chirp starts. */
  delaySamples: number;
  /** Amplitude of the direct sound. Default 1. */
  gain?: number;
}

export interface RoomRecordingOptions extends RoomOptions {
  spec: ChirpSpec;
  sampleRate: number;
  length: number;
  chirps: readonly RoomChirp[];
  /** White noise standard deviation. Default 0. */
  noiseStd?: number;
  /**
   * Standard deviation of low-frequency (brown, -6 dB/octave) noise, like voices, fans and
   * traffic, which dominate real rooms. Default 0.
   */
  lowNoiseStd?: number;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gaussian(rand: () => number): number {
  const u = Math.max(rand(), 1e-12);
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand());
}

/**
 * Room impulse response without the direct path, scaled so its energy is `drrDb` below a unit
 * direct sound. Starts 1 ms after the direct sound (the first reflection can't arrive earlier).
 */
export function roomEchoes(sampleRate: number, options: RoomOptions = {}): Float64Array {
  const { rt60Ms = 400, drrDb = 0, earlyReflections = 6, seed = 1 } = options;
  const rand = mulberry32(seed);
  const length = Math.ceil((rt60Ms / 1000) * sampleRate);
  const h = new Float64Array(length);
  const start = Math.ceil(sampleRate / 1000);
  for (let r = 0; r < earlyReflections; r++) {
    const at = start + Math.floor(rand() * (0.02 * sampleRate));
    if (at < length) h[at] = (h[at] as number) + (rand() < 0.5 ? -1 : 1) * (0.3 + 0.7 * rand());
  }
  const decay = Math.log(1000) / length; // -60 dB over rt60
  for (let i = start; i < length; i++) {
    h[i] = (h[i] as number) + 0.3 * gaussian(rand) * Math.exp(-decay * i);
  }
  let energy = 0;
  for (const v of h) energy += v * v;
  const scale = Math.sqrt(10 ** (-drrDb / 10) / Math.max(energy, 1e-12));
  for (let i = 0; i < length; i++) h[i] = (h[i] as number) * scale;
  return h;
}

/** A recording of Chirps played in a reverberant room, with optional white noise. */
export function synthesizeRoomRecording(options: RoomRecordingOptions): Float32Array {
  const { spec, sampleRate, length, chirps, noiseStd = 0, lowNoiseStd = 0, seed = 1 } = options;
  const chirp = generateChirp(spec, sampleRate);
  const out = new Float64Array(length);
  const rand = mulberry32(seed * 7919 + 13);
  if (noiseStd > 0) for (let i = 0; i < length; i++) out[i] = noiseStd * gaussian(rand);
  if (lowNoiseStd > 0) {
    // Leaky integrator of white noise: brown noise with a corner near 20 Hz.
    const leak = Math.exp((-2 * Math.PI * 20) / sampleRate);
    const brown = new Float64Array(length);
    let y = 0;
    let energy = 0;
    for (let i = 0; i < length; i++) {
      y = leak * y + gaussian(rand);
      brown[i] = y;
      energy += y * y;
    }
    const scale = lowNoiseStd / Math.sqrt(energy / Math.max(1, length));
    for (let i = 0; i < length; i++) out[i] = (out[i] as number) + scale * (brown[i] as number);
  }
  chirps.forEach(({ delaySamples, gain = 1 }, index) => {
    const echoes = roomEchoes(sampleRate, { ...options, seed: seed * 31 + index });
    // Direct path at a fractional delay (linear interpolation is enough for tests).
    const base = Math.floor(delaySamples);
    const frac = delaySamples - base;
    for (let i = 0; i < chirp.length; i++) {
      const v = gain * (chirp[i] as number);
      const a = base + i;
      if (a >= 0 && a < length) out[a] = (out[a] as number) + v * (1 - frac);
      if (a + 1 >= 0 && a + 1 < length) out[a + 1] = (out[a + 1] as number) + v * frac;
    }
    // Echoes: chirp convolved with the room response, after the direct sound.
    for (let k = 0; k < echoes.length; k++) {
      const e = echoes[k] as number;
      if (e === 0) continue;
      const off = base + k;
      if (off >= length) break;
      for (let i = 0; i < chirp.length; i++) {
        const a = off + i;
        if (a >= 0 && a < length) out[a] = (out[a] as number) + gain * e * (chirp[i] as number);
      }
    }
  });
  return Float32Array.from(out);
}
