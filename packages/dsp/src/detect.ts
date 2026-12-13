import type { Confidence } from "@beep-beep/protocol";
import { fft, nextPow2 } from "./fft";

/** A Chirp found in a recording; the protocol `Detection` minus its emitter. */
export interface ChirpHit {
  /** Fractional sample index of the Chirp's first sample in the recording. */
  sampleIndex: number;
  confidence: Confidence;
}

export interface DetectOptions {
  /**
   * Minimum distance in samples between two hits. Defaults to the template length, so
   * one Chirp's correlation lobe is never reported twice. Pass about half a Slot so an echo
   * of one Chirp can't be taken for the next.
   */
  minSeparation?: number;
  /**
   * How far before the strongest correlation peak to look for the direct sound, in samples.
   * Echoes can be stronger than the direct path, which always arrives first. Default: 20 ms at
   * 48 kHz (960 samples).
   */
  firstArrivalWindow?: number;
  /** A peak counts as the direct sound if it is at least this fraction of the strongest one. Default 0.5. */
  firstArrivalRatio?: number;
}

/**
 * Peak-to-noise ratio that maps to Confidence 0. Noise alone rarely peaks above ~4.5 times the
 * correlation's median over a few seconds of audio.
 */
const NOISE_PNR = 4;

/** Confidence in [0, 1] from a peak-to-noise ratio: 0 at NOISE_PNR, 0.5 at ~5.7, 0.9 at ~12.6. */
function confidenceFromPnr(pnr: number): number {
  if (!(pnr > NOISE_PNR)) return 0;
  return 1 - (NOISE_PNR / pnr) ** 2;
}

/**
 * Find the `count` strongest Chirps in `recording` with a matched filter.
 *
 * The recording is cross-correlated with `template` through the FFT. The analytic (Hilbert)
 * correlation gives a smooth envelope, so parabolic interpolation yields sub-sample positions
 * even for carriers near Nyquist.
 *
 * Confidence compares each peak with the envelope's median, the matched filter's own noise
 * floor. Sound outside the Chirp's band (voices, fans) and the Chirp's echoes don't lower it,
 * unlike a plain normalised correlation. It is 0 for peaks noise alone produces and above 0.9
 * for a clear Chirp.
 *
 * Each hit is moved to the direct sound: the earliest peak within `firstArrivalWindow` before
 * the strongest one that reaches `firstArrivalRatio` of it.
 *
 * Returns up to `count` hits sorted by position; fewer if the recording is too short.
 */
export function detectChirps(
  recording: Float32Array | Float64Array,
  template: Float32Array | Float64Array,
  count: number,
  options: DetectOptions = {},
): ChirpHit[] {
  const n = recording.length;
  const m = template.length;
  if (count <= 0 || m === 0 || n < m) return [];
  const lags = n - m + 1;
  const size = nextPow2(n);

  // Pack recording (real) and template (imaginary) into one FFT, then split the spectra.
  const re = new Float64Array(size);
  const im = new Float64Array(size);
  for (let i = 0; i < n; i++) re[i] = recording[i] as number;
  for (let i = 0; i < m; i++) im[i] = template[i] as number;
  fft(re, im);

  // Cross-correlation spectrum R * conj(T), keeping only positive frequencies (x2) for the
  // analytic signal. Spectra: R[k] = (Z[k] + conj(Z[-k]))/2, T[k] = (Z[k] - conj(Z[-k]))/(2i).
  const outRe = new Float64Array(size);
  const outIm = new Float64Array(size);
  const half = size / 2;
  for (let k = 0; k <= half; k++) {
    const j = (size - k) & (size - 1);
    const zr = re[k] as number;
    const zi = im[k] as number;
    const cr = re[j] as number;
    const ci = -(im[j] as number); // conj(Z[-k])
    const rr = (zr + cr) / 2;
    const ri = (zi + ci) / 2;
    const tr = (zi - ci) / 2;
    const ti = -(zr - cr) / 2;
    // R * conj(T)
    const pr = rr * tr + ri * ti;
    const pi = ri * tr - rr * ti;
    const scale = k === 0 || k === half ? 1 : 2;
    outRe[k] = pr * scale;
    outIm[k] = pi * scale;
  }
  fft(outRe, outIm, true);

  // Correlation envelope. Each peak is compared with the envelope's median around it (a CFAR
  // detector), so a loud Chirp's reverb tail can't pass for another Chirp.
  const env = new Float64Array(lags);
  for (let k = 0; k < lags; k++) env[k] = Math.hypot(outRe[k] as number, outIm[k] as number);
  const guard = Math.max(8, Math.ceil(m / 25));
  const span = m * 2;
  // Floor for the noise estimate, so digital silence or FFT round-off can't look like a clean
  // background: 80 dB below the strongest correlation, and never below float round-off.
  let maxEnv = 0;
  for (const v of env) maxEnv = Math.max(maxEnv, v);
  const floor = Math.max(1e-4 * maxEnv, 1e-9 * Math.sqrt(m) * size);

  const separation = Math.max(1, Math.floor(options.minSeparation ?? m));
  const window = Math.max(0, Math.floor(options.firstArrivalWindow ?? 960));
  const ratio = options.firstArrivalRatio ?? 0.5;
  // Rank candidates by how far they stand above their surroundings, not by loudness: a quiet
  // far Chirp must beat the louder reverb tail of the Peer's own Chirp.
  const work = cfarScore(env, guard, span, floor);
  const hits: ChirpHit[] = [];
  for (let c = 0; c < count; c++) {
    let best = -1;
    let bestValue = -1;
    for (let k = 0; k < lags; k++) {
      const v = work[k] as number;
      if (v > bestValue) {
        bestValue = v;
        best = k;
      }
    }
    if (best < 0 || bestValue < 0) break;
    const peak = env[best] as number;
    const noise = Math.max(localNoise(env, best, guard, span), floor);
    const direct = firstArrival(env, best, window, Math.max(ratio * peak, NOISE_PNR * noise));
    const confidence = confidenceFromPnr(peak / noise);
    hits.push({ sampleIndex: refine(env, direct), confidence });
    const lo = Math.max(0, best - separation + 1);
    const hi = Math.min(lags - 1, best + separation - 1);
    for (let k = lo; k <= hi; k++) work[k] = -1;
  }
  return hits.sort((a, b) => a.sampleIndex - b.sampleIndex);
}

/** Envelope divided by the RMS of its surroundings (`span` each side, skipping `guard`). */
function cfarScore(env: Float64Array, guard: number, span: number, floor: number): Float64Array {
  const n = env.length;
  const prefix = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) prefix[i + 1] = (prefix[i] as number) + (env[i] as number) ** 2;
  const sum = (a: number, b: number) =>
    (prefix[Math.min(n, Math.max(0, b))] as number) -
    (prefix[Math.min(n, Math.max(0, a))] as number);
  const score = new Float64Array(n);
  for (let k = 0; k < n; k++) {
    const leftA = Math.max(0, k - guard - span);
    const leftB = Math.max(0, k - guard);
    const rightA = Math.min(n, k + guard + 1);
    const rightB = Math.min(n, k + guard + 1 + span);
    const count = leftB - leftA + (rightB - rightA);
    const power = count > 0 ? (sum(leftA, leftB) + sum(rightA, rightB)) / count : 0;
    score[k] = (env[k] as number) / Math.max(Math.sqrt(power), floor);
  }
  return score;
}

/** Median of the envelope within `span` of `k`, leaving out `guard` samples on each side. */
function localNoise(env: Float64Array, k: number, guard: number, span: number): number {
  const values: number[] = [];
  for (let i = Math.max(0, k - guard - span); i < Math.max(0, k - guard); i++)
    values.push(env[i] as number);
  for (let i = k + guard + 1; i <= Math.min(env.length - 1, k + guard + span); i++)
    values.push(env[i] as number);
  return median(Float64Array.from(values));
}

/** Earliest local maximum in [peak - window, peak] at or above `level`; `peak` if none. */
function firstArrival(env: Float64Array, peak: number, window: number, level: number): number {
  for (let k = Math.max(1, peak - window); k < peak; k++) {
    const v = env[k] as number;
    if (v >= level && v >= (env[k - 1] as number) && v >= (env[k + 1] as number)) return k;
  }
  return peak;
}

/** Median of the values (copies; the input is left untouched). */
function median(values: Float64Array): number {
  if (values.length === 0) return 0;
  const sorted = Float64Array.from(values).sort();
  const mid = sorted.length >> 1;
  return sorted.length % 2
    ? (sorted[mid] as number)
    : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
}

/** Parabolic interpolation of the peak at integer `k`. */
function refine(values: Float64Array, k: number): number {
  if (k <= 0 || k >= values.length - 1) return k;
  const a = values[k - 1] as number;
  const b = values[k] as number;
  const c = values[k + 1] as number;
  const denom = a - 2 * b + c;
  if (denom >= 0) return k;
  return k + (0.5 * (a - c)) / denom;
}
