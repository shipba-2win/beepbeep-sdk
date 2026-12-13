import type { ChirpSpec } from "@beep-beep/protocol";
import { chirpLength, chirpSample } from "./chirp";

export interface SynthChirp {
  /** Fractional sample index where the Chirp starts. */
  delaySamples: number;
  /** Amplitude multiplier (attenuation). Default 1. */
  gain?: number;
}

export interface SynthOptions {
  spec: ChirpSpec;
  sampleRate: number;
  /** Recording length in samples. */
  length: number;
  chirps: readonly SynthChirp[];
  /** Standard deviation of white Gaussian noise. Default 0. */
  noiseStd?: number;
  /** Seed for the noise generator, for reproducible tests. Default 1. */
  seed?: number;
}

/** Deterministic uniform PRNG in [0, 1). */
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

/**
 * Build a recording with Chirps at known (fractional) delays, attenuation and white noise.
 * Each Chirp is evaluated analytically at its fractional offset, not interpolated.
 */
export function synthesizeRecording(options: SynthOptions): Float32Array {
  const { spec, sampleRate, length, chirps, noiseStd = 0, seed = 1 } = options;
  const out = new Float64Array(length);
  if (noiseStd > 0) {
    const rand = mulberry32(seed);
    for (let i = 0; i < length; i += 2) {
      const u = Math.max(rand(), 1e-12);
      const r = noiseStd * Math.sqrt(-2 * Math.log(u));
      const angle = 2 * Math.PI * rand();
      out[i] = r * Math.cos(angle);
      if (i + 1 < length) out[i + 1] = r * Math.sin(angle);
    }
  }
  const span = chirpLength(spec, sampleRate);
  for (const { delaySamples, gain = 1 } of chirps) {
    const start = Math.max(0, Math.ceil(delaySamples));
    const end = Math.min(length, Math.ceil(delaySamples + span));
    for (let i = start; i < end; i++) {
      out[i] = (out[i] as number) + gain * chirpSample(spec, sampleRate, i - delaySamples);
    }
  }
  return Float32Array.from(out);
}
