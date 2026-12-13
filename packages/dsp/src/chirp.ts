import type { ChirpSpec } from "@beep-beep/protocol";

/** Number of samples in a Chirp of `spec` at `sampleRate`. */
export function chirpLength(spec: ChirpSpec, sampleRate: number): number {
  return Math.max(1, Math.round((spec.durationMs / 1000) * sampleRate));
}

/**
 * Value of the Chirp at fractional sample position `x` (0 = first sample). Zero outside
 * `[0, chirpLength)`. Shared by {@link generateChirp} and the synthetic-recording helper so
 * fractional delays are exact rather than interpolated.
 */
export function chirpSample(spec: ChirpSpec, sampleRate: number, x: number): number {
  const length = chirpLength(spec, sampleRate);
  if (x < 0 || x >= length) return 0;
  const t = x / sampleRate;
  const duration = length / sampleRate;
  const phase = 2 * Math.PI * (spec.f0Hz * t + ((spec.f1Hz - spec.f0Hz) / (2 * duration)) * t * t);
  const fade = (spec.fadeMs / 1000) * sampleRate;
  let window = 1;
  if (fade > 0) {
    const edge = Math.min(x, length - x);
    if (edge < fade) window = 0.5 * (1 - Math.cos((Math.PI * edge) / fade));
  }
  return window * Math.sin(phase);
}

/** Generate the Chirp: a linear sweep with raised-cosine fade in/out, peak amplitude <= 1. */
export function generateChirp(spec: ChirpSpec, sampleRate: number): Float32Array {
  const out = new Float32Array(chirpLength(spec, sampleRate));
  for (let i = 0; i < out.length; i++) out[i] = chirpSample(spec, sampleRate, i);
  return out;
}
