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
   * one Chirp's correlation lobe is never reported twice.
   */
  minSeparation?: number;
}

/**
 * Find the `count` strongest Chirps in `recording` with a matched filter.
 *
 * The recording is cross-correlated with `template` through the FFT. The analytic (Hilbert)
 * correlation gives a smooth envelope, so parabolic interpolation yields sub-sample positions
 * even for carriers near Nyquist. The envelope is normalised by the template norm and the local
 * recording energy, so Confidence is the normalised correlation in [0, 1]: near 1 for a clean
 * Chirp, about sqrt(S / (S + N)) with noise, and low (~0.1-0.2) for noise alone.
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

  // Normalisation: template norm and sliding recording energy.
  let templateEnergy = 0;
  for (let i = 0; i < m; i++) templateEnergy += (template[i] as number) ** 2;
  const prefix = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) prefix[i + 1] = (prefix[i] as number) + (recording[i] as number) ** 2;
  const meanPower = (prefix[n] as number) / n;
  // Floor the window energy so silence (or FFT round-off) can't score as a match.
  const floor = 1e-6 * meanPower * m + 1e-8 * m;
  const ncc = new Float64Array(lags);
  for (let k = 0; k < lags; k++) {
    const energy = Math.max((prefix[k + m] as number) - (prefix[k] as number), floor);
    const mag = Math.hypot(outRe[k] as number, outIm[k] as number) / size;
    ncc[k] = Math.min(1, mag / Math.sqrt(energy * templateEnergy));
  }

  const separation = Math.max(1, Math.floor(options.minSeparation ?? m));
  const work = Float64Array.from(ncc);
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
    if (best < 0) break;
    hits.push({ sampleIndex: refine(ncc, best), confidence: ncc[best] as number });
    const lo = Math.max(0, best - separation + 1);
    const hi = Math.min(lags - 1, best + separation - 1);
    for (let k = lo; k <= hi; k++) work[k] = -1;
  }
  return hits.sort((a, b) => a.sampleIndex - b.sampleIndex);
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
