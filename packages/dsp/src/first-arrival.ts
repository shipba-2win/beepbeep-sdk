import { fft, nextPow2 } from "./fft";

/**
 * Finding the direct sound of a Chirp when a reflection is louder (BeepBeep paper, §4.3).
 *
 * The direct sound always arrives first but past a couple of metres it is often weaker than a
 * reflection off a wall or table. Taking the strongest correlation peak then reports the
 * reflection, which travelled further, and distances grow with range.
 */

/**
 * Earliest local maximum of `env` in [peak - window, peak] that clears `minLevel` (the noise
 * floor) and whose sharpness is at least `ratio` times the sharpest candidate's. Sharpness is a
 * peak's height over the mean envelope within `vicinity` of it, leaving out its own lobe
 * (`guard` each side). `peak` itself is always a candidate and the fallback.
 */
export function sharpestEarlyPeak(
  env: Float64Array,
  peak: number,
  window: number,
  ratio: number,
  minLevel: number,
  guard: number,
  vicinity: number,
): number {
  const sharpness = (k: number): number => {
    let sum = 0;
    let count = 0;
    const lo = Math.max(0, k - guard - vicinity);
    const hi = Math.min(env.length - 1, k + guard + vicinity);
    for (let i = lo; i <= hi; i++) {
      if (Math.abs(i - k) <= guard) continue;
      sum += env[i] as number;
      count++;
    }
    return (env[k] as number) / Math.max(count > 0 ? sum / count : 0, 1e-300);
  };
  const candidates: number[] = [];
  for (let k = Math.max(1, peak - window); k < peak; k++) {
    const v = env[k] as number;
    if (v >= minLevel && v >= (env[k - 1] as number) && v >= (env[k + 1] as number)) {
      candidates.push(k);
    }
  }
  candidates.push(peak);
  const scores = candidates.map(sharpness);
  const top = Math.max(...scores);
  for (let i = 0; i < candidates.length; i++) {
    if ((scores[i] as number) >= ratio * top) return candidates[i] as number;
  }
  return peak;
}

/** A sound path in the correlation: fractional lag and complex amplitude. */
interface Path {
  lag: number;
  re: number;
  im: number;
}

/**
 * The template's analytic autocorrelation, the shape one sound path leaves in the complex
 * correlation, at any fractional lag. Computed once per template through a small FFT.
 */
export class PathShape {
  private readonly size: number;
  /** Offsets kept each side of a path's lag. */
  readonly reach: number;
  /** |T|^2, real: the analytic autocorrelation's spectrum. */
  private readonly spectrum: Float64Array;
  private readonly cache = new Map<number, { re: Float64Array; im: Float64Array }>();

  /** `reach`: how far from a path's lag its shape is needed, in samples. */
  constructor(template: Float32Array | Float64Array, reach: number) {
    const m = template.length;
    this.size = nextPow2(2 * m);
    this.reach = Math.max(1, Math.min(this.size / 2 - 1, Math.ceil(reach)));
    const re = new Float64Array(this.size);
    const im = new Float64Array(this.size);
    for (let i = 0; i < m; i++) re[i] = template[i] as number;
    fft(re, im);
    // |T|^2 on positive frequencies (x2), the analytic autocorrelation's spectrum.
    this.spectrum = new Float64Array(this.size);
    const half = this.size / 2;
    for (let k = 0; k <= half; k++) {
      const power = (re[k] as number) ** 2 + (im[k] as number) ** 2;
      this.spectrum[k] = power * (k === 0 || k === half ? 1 : 2);
    }
  }

  /**
   * Shape shifted by `frac` in [0, 1): `re[j], im[j]` is the correlation at lag offset
   * `j - half` from the path's integer lag, for offsets up to `reach`. Cached by `frac`
   * rounded to 1/64 sample.
   */
  shifted(frac: number): { re: Float64Array; im: Float64Array; half: number } {
    const key = Math.round(frac * 64);
    let out = this.cache.get(key);
    if (!out) {
      const f = key / 64;
      const n = this.size;
      const re = new Float64Array(n);
      const im = new Float64Array(n);
      for (let k = 0; k <= n / 2; k++) {
        const a = (-2 * Math.PI * k * f) / n;
        const s = this.spectrum[k] as number;
        re[k] = s * Math.cos(a);
        im[k] = s * Math.sin(a);
      }
      fft(re, im, true);
      // Keep offsets -reach..reach, with offset 0 in the middle.
      const half = this.reach;
      out = { re: new Float64Array(2 * half + 1), im: new Float64Array(2 * half + 1) };
      for (let j = 0; j <= 2 * half; j++) {
        const src = (j - half + n) % n;
        out.re[j] = re[src] as number;
        out.im[j] = im[src] as number;
      }
      if (this.cache.size > 64) this.cache.clear();
      this.cache.set(key, out);
    }
    return { ...out, half: this.reach };
  }

  /** Half-width of the main lobe: twice the distance to where it falls to half its peak. */
  get lobe(): number {
    const s = this.shifted(0);
    const peak = Math.hypot(s.re[s.half] as number, s.im[s.half] as number);
    let k = 1;
    while (
      k < s.half - 1 &&
      Math.hypot(s.re[s.half + k] as number, s.im[s.half + k] as number) > 0.5 * peak
    ) {
      k++;
    }
    return 2 * k;
  }
}

export interface ResolveOptions {
  /** Lags searched before and after the strongest peak. */
  window: number;
  /** Minimum amplitude (envelope units) a path needs; the local noise floor times its PNR. */
  minLevel: number;
  /** An earlier path is the direct sound if it is at least this fraction of the strongest. */
  ratio: number;
  /** Half-width of a path's main lobe in samples. */
  lobe: number;
}

/**
 * Two-path fit around a chosen peak: models the complex correlation near it as the sum of
 * that path and the strongest other one within `window`, re-estimating each after subtracting
 * the other, so a nearby louder reflection neither hides the direct sound nor pulls its peak.
 * Returns the fractional lag of the earliest path that is at least `ratio` of the strongest
 * and above `minLevel`.
 *
 * `corrRe`, `corrIm` are the complex correlation and `env` its magnitude.
 */
export function resolveDirectPath(
  corrRe: Float64Array,
  corrIm: Float64Array,
  env: Float64Array,
  shape: PathShape,
  start: number,
  options: ResolveOptions,
): number {
  const n = env.length;
  const window = Math.min(options.window, shape.reach - options.lobe);
  const lo = Math.max(0, start - window - options.lobe);
  const hi = Math.min(n - 1, start + window + options.lobe);
  const len = hi - lo + 1;
  const resRe = new Float64Array(len);
  const resIm = new Float64Array(len);
  const reset = () => {
    for (let i = 0; i < len; i++) {
      resRe[i] = corrRe[lo + i] as number;
      resIm[i] = corrIm[lo + i] as number;
    }
  };

  // Add (sign +1) or remove (sign -1) a path's shape from the residual.
  const apply = (p: Path, sign: number) => {
    const base = Math.floor(p.lag);
    const s = shape.shifted(p.lag - base);
    for (let i = 0; i < len; i++) {
      const j = lo + i - base + s.half;
      if (j < 0 || j >= s.re.length) continue;
      const r = s.re[j] as number;
      const q = s.im[j] as number;
      resRe[i] = (resRe[i] as number) + sign * (p.re * r - p.im * q);
      resIm[i] = (resIm[i] as number) + sign * (p.re * q + p.im * r);
    }
  };

  // Locate a path near `guess` (within `radius`) in the residual and fit its amplitude.
  const fit = (guess: number, radius: number): Path => {
    let k = Math.round(guess);
    let best = -1;
    for (let i = Math.max(lo + 1, k - radius); i <= Math.min(hi - 1, k + radius); i++) {
      const v = Math.hypot(resRe[i - lo] as number, resIm[i - lo] as number);
      if (v > best) {
        best = v;
        k = i;
      }
    }
    const mag = (i: number) => Math.hypot(resRe[i - lo] as number, resIm[i - lo] as number);
    let lag = k;
    if (k > lo && k < hi) {
      const a = mag(k - 1);
      const b = mag(k);
      const c = mag(k + 1);
      const denom = a - 2 * b + c;
      if (denom < 0) lag = k + (0.5 * (a - c)) / denom;
    }
    // Least-squares complex amplitude over the main lobe.
    const base = Math.floor(lag);
    const s = shape.shifted(lag - base);
    let nr = 0;
    let ni = 0;
    let d = 0;
    for (let i = Math.max(lo, base - options.lobe); i <= Math.min(hi, base + options.lobe); i++) {
      const j = i - base + s.half;
      const r = s.re[j] as number;
      const q = s.im[j] as number;
      const xr = resRe[i - lo] as number;
      const xi = resIm[i - lo] as number;
      nr += xr * r + xi * q; // x * conj(shape)
      ni += xi * r - xr * q;
      d += r * r + q * q;
    }
    return { lag, re: d > 0 ? nr / d : 0, im: d > 0 ? ni / d : 0 };
  };

  // Scale of the shape's own peak, so path amplitudes convert to envelope units.
  const s0 = shape.shifted(0);
  const unit = Math.hypot(s0.re[s0.half] as number, s0.im[s0.half] as number);
  const level = (p: Path) => Math.hypot(p.re, p.im) * unit;

  reset();
  let a = fit(start, 1);
  apply(a, -1);
  // The strongest other path within the window, away from the first one's peak.
  let other = -1;
  let otherValue = -1;
  for (let k = Math.max(lo, start - window); k <= Math.min(hi, start + window); k++) {
    if (Math.abs(k - a.lag) < 2) continue;
    const v = Math.hypot(resRe[k - lo] as number, resIm[k - lo] as number);
    if (v > otherValue) {
      otherValue = v;
      other = k;
    }
  }
  // Ignore what's left if it is noise or too weak to move the first path.
  if (other < 0 || otherValue < Math.max(options.minLevel, 0.1 * level(a))) return a.lag;
  let b = fit(other, 1);
  apply(b, -1);
  for (let iter = 0; iter < 3; iter++) {
    apply(a, 1);
    a = fit(a.lag, options.lobe >> 1);
    apply(a, -1);
    apply(b, 1);
    b = fit(b.lag, options.lobe >> 1);
    apply(b, -1);
  }
  // Overlapping lobes: alternating refits converge slowly, so finish with a joint fit.
  if (Math.abs(a.lag - b.lag) < 3 * options.lobe) {
    apply(a, 1);
    apply(b, 1);
    [a, b] = jointFit(resRe, resIm, lo, shape, a.lag, b.lag, options.lobe);
  }
  const [early, late] = a.lag <= b.lag ? [a, b] : [b, a];
  const strongest = Math.max(level(early), level(late));
  if (
    Math.abs(early.lag - start) <= window &&
    level(early) >= options.minLevel &&
    level(early) >= options.ratio * strongest
  ) {
    return early.lag;
  }
  return late.lag;
}

/**
 * Least-squares fit of two paths to the correlation `re, im` (starting at lag `lo`): complex
 * amplitudes solved jointly for given lags, lags improved by a coordinate search down to 1/32
 * sample around the starting guesses.
 */
function jointFit(
  re: Float64Array,
  im: Float64Array,
  lo: number,
  shape: PathShape,
  lagA: number,
  lagB: number,
  lobe: number,
): [Path, Path] {
  const from = Math.max(lo, Math.floor(Math.min(lagA, lagB)) - lobe);
  const to = Math.min(lo + re.length - 1, Math.ceil(Math.max(lagA, lagB)) + lobe);
  const snap = (lag: number) => Math.round(lag * 32) / 32;

  // Residual energy and amplitudes for paths at lags `x`, `y`.
  const solve = (x: number, y: number) => {
    const bx = Math.floor(x);
    const by = Math.floor(y);
    const sx = shape.shifted(x - bx);
    const sy = shape.shifted(y - by);
    // Normal equations: [Gaa Gab; Gba Gbb] [a; b] = [ha; hb], complex.
    let gaa = 0;
    let gbb = 0;
    let gabR = 0;
    let gabI = 0;
    let haR = 0;
    let haI = 0;
    let hbR = 0;
    let hbI = 0;
    let energy = 0;
    for (let i = from; i <= to; i++) {
      const jx = i - bx + sx.half;
      const jy = i - by + sy.half;
      const ar = sx.re[jx] ?? 0;
      const ai = sx.im[jx] ?? 0;
      const br = sy.re[jy] ?? 0;
      const bi = sy.im[jy] ?? 0;
      const xr = re[i - lo] as number;
      const xi = im[i - lo] as number;
      gaa += ar * ar + ai * ai;
      gbb += br * br + bi * bi;
      // conj(A) * B
      gabR += ar * br + ai * bi;
      gabI += ar * bi - ai * br;
      // conj(A) * x, conj(B) * x
      haR += ar * xr + ai * xi;
      haI += ar * xi - ai * xr;
      hbR += br * xr + bi * xi;
      hbI += br * xi - bi * xr;
      energy += xr * xr + xi * xi;
    }
    // det = gaa*gbb - |gab|^2 (real); a = (gbb*ha - gab*hb)/det, b = (gaa*hb - conj(gab)*ha)/det.
    const det = gaa * gbb - (gabR * gabR + gabI * gabI);
    if (!(det > 1e-12 * gaa * gbb)) return { energy: Number.POSITIVE_INFINITY, a: null, b: null };
    const aR = (gbb * haR - (gabR * hbR - gabI * hbI)) / det;
    const aI = (gbb * haI - (gabR * hbI + gabI * hbR)) / det;
    const bR = (gaa * hbR - (gabR * haR + gabI * haI)) / det;
    const bI = (gaa * hbI - (gabR * haI - gabI * haR)) / det;
    // Residual energy = |x|^2 - Re(conj(a) ha + conj(b) hb) at the LS optimum.
    const fitted = aR * haR + aI * haI + bR * hbR + bI * hbI;
    return {
      energy: energy - fitted,
      a: { lag: x, re: aR, im: aI },
      b: { lag: y, re: bR, im: bI },
    };
  };

  let x = snap(lagA);
  let y = snap(lagB);
  let best = solve(x, y);
  for (const step of [2, 1, 0.5, 0.25, 0.125, 0.0625, 0.03125]) {
    for (let improved = true, rounds = 0; improved && rounds < 8; rounds++) {
      improved = false;
      for (const [dx, dy] of [
        [step, 0],
        [-step, 0],
        [0, step],
        [0, -step],
      ] as const) {
        const nx = x + dx;
        const ny = y + dy;
        if (Math.abs(nx - ny) < 1) continue;
        const trial = solve(nx, ny);
        if (trial.energy < best.energy) {
          best = trial;
          x = nx;
          y = ny;
          improved = true;
        }
      }
    }
  }
  if (!best.a || !best.b)
    return [
      { lag: lagA, re: 0, im: 0 },
      { lag: lagB, re: 0, im: 0 },
    ];
  return [best.a, best.b];
}
