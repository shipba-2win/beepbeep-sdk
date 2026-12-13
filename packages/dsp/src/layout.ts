import type { PairDistance, PeerId, Position } from "@beep-beep/protocol";

/** Below this |y| (cm) a Peer counts as lying on the +x axis when choosing the mirror side. */
const AXIS_EPS_CM = 1e-6;
const REFINE_ITERATIONS = 300;
/** Confidence floor so a zero-Confidence pair still weakly constrains the fit. */
const MIN_WEIGHT = 1e-3;
const MULTISTART_MAX_PEERS = 8;

/**
 * Layout solver: relative 2D positions (cm) of `order`'s Peers from a Distance Matrix.
 *
 * Classical MDS gives the initial guess, then Confidence-weighted least squares (stress
 * minimisation) refines it. The result is moved into the Layout frame (ADR 0005):
 * `order[0]` at (0, 0), `order[1]` on the +x axis, the first Peer off that axis at y > 0.
 *
 * Returns `null` for fewer than 3 Peers. Never returns NaN or Infinity: non-finite or negative
 * distances count as missing, missing pairs are inferred from the others, and triangle-inequality
 * violations are clamped. Collinear Peers come out on the x axis (y = 0).
 *
 * Pure: no I/O, deterministic.
 */
export function layout(
  order: readonly PeerId[],
  distances: readonly PairDistance[],
): Position[] | null {
  const n = order.length;
  if (n < 3) return null;

  const index = new Map<PeerId, number>();
  order.forEach((id, i) => {
    if (!index.has(id)) index.set(id, i);
  });

  // Symmetric distance and weight matrices; weight 0 marks a missing pair.
  const d = matrix(n, Number.NaN);
  const w = matrix(n, 0);
  for (const p of distances) {
    const i = index.get(p.a);
    const j = index.get(p.b);
    if (i === undefined || j === undefined || i === j) continue;
    if (!Number.isFinite(p.cm) || p.cm < 0) continue;
    const conf = Number.isFinite(p.confidence) ? Math.min(1, Math.max(0, p.confidence)) : 0;
    const weight = Math.max(conf, MIN_WEIGHT);
    set(d, i, j, p.cm);
    set(w, i, j, weight);
  }

  completeAndClamp(d, n);

  const framed = toFrame(solve(d, w, n));

  return order.map((peerId, i) => ({
    peerId,
    // `+ 0` turns -0 into 0 so results compare and serialize cleanly.
    x: finite(framed[i]?.x) + 0,
    y: finite(framed[i]?.y) + 0,
  }));
}

type Pt = { x: number; y: number };

function matrix(n: number, fill: number): number[][] {
  return Array.from({ length: n }, () => new Array<number>(n).fill(fill));
}

function set(m: number[][], i: number, j: number, v: number) {
  (m[i] as number[])[j] = v;
  (m[j] as number[])[i] = v;
}

function finite(v: number | undefined): number {
  return v !== undefined && Number.isFinite(v) ? v : 0;
}

/**
 * Fills missing pairs with the shortest path through known pairs (their mean when the graph is
 * disconnected), and clamps every distance to that shortest path so the triangle inequality holds.
 */
function completeAndClamp(d: number[][], n: number) {
  let sum = 0;
  let count = 0;
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const v = (d[i] as number[])[j] as number;
      if (!Number.isNaN(v)) {
        sum += v;
        count++;
      }
    }
  }
  const mean = count > 0 ? sum / count : 1;

  const sp = d.map((row, i) =>
    row.map((v, j) => (i === j ? 0 : Number.isNaN(v) ? Number.POSITIVE_INFINITY : v)),
  );
  for (let k = 0; k < n; k++) {
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < n; j++) {
        const via = ((sp[i] as number[])[k] as number) + ((sp[k] as number[])[j] as number);
        if (via < ((sp[i] as number[])[j] as number)) (sp[i] as number[])[j] = via;
      }
    }
  }
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      const v = (sp[i] as number[])[j] as number;
      (d[i] as number[])[j] = i === j ? 0 : Number.isFinite(v) ? v : mean;
    }
  }
}

/**
 * Refines the MDS guess, then retries from guesses with one Peer mirrored across the line through
 * two others (the usual local minimum when a noisy distance flips a Peer) and keeps the lowest
 * weighted stress. The extra starts are skipped for large groups.
 */
function solve(d: number[][], w: number[][], n: number): Pt[] {
  const init = classicalMds(d, n);
  const starts: Pt[][] = [init];
  if (n <= MULTISTART_MAX_PEERS) {
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < n; j++) {
        for (let k = j + 1; k < n; k++) {
          if (i === j || i === k) continue;
          const mirrored = reflect(init[i] as Pt, init[j] as Pt, init[k] as Pt);
          if (mirrored) starts.push(init.map((p, m) => (m === i ? mirrored : p)));
        }
      }
    }
  }
  let best = init;
  let bestStress = Number.POSITIVE_INFINITY;
  for (const start of starts) {
    const pts = start.map((p) => ({ ...p }));
    refine(pts, d, w, n);
    const s = stress(pts, d, w, n);
    if (s < bestStress - 1e-9) {
      bestStress = s;
      best = pts;
    }
  }
  return best;
}

function reflect(p: Pt, a: Pt, b: Pt): Pt | null {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  if (len2 < 1e-12) return null;
  const t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2;
  const fx = a.x + t * dx;
  const fy = a.y + t * dy;
  return { x: 2 * fx - p.x, y: 2 * fy - p.y };
}

function stress(pts: Pt[], d: number[][], w: number[][], n: number): number {
  let s = 0;
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const e =
        Math.hypot((pts[i] as Pt).x - (pts[j] as Pt).x, (pts[i] as Pt).y - (pts[j] as Pt).y) -
        ((d[i] as number[])[j] as number);
      s += ((w[i] as number[])[j] as number) * e * e;
    }
  }
  return s;
}

/** Classical (Torgerson) MDS into 2 dimensions. */
function classicalMds(d: number[][], n: number): Pt[] {
  const sq = d.map((row) => row.map((v) => v * v));
  const rowMean = sq.map((row) => row.reduce((a, b) => a + b, 0) / n);
  const total = rowMean.reduce((a, b) => a + b, 0) / n;
  // B = -1/2 J D^2 J
  const b = sq.map((row, i) =>
    row.map((v, j) => -0.5 * (v - (rowMean[i] as number) - (rowMean[j] as number) + total)),
  );

  const first = topEigen(b, n, []);
  const second = topEigen(b, n, [first.vec]);
  const sx = Math.sqrt(Math.max(first.val, 0));
  const sy = Math.sqrt(Math.max(second.val, 0));
  return Array.from({ length: n }, (_, i) => ({
    x: sx * ((first.vec[i] as number) ?? 0),
    y: sy * ((second.vec[i] as number) ?? 0),
  }));
}

/** Dominant eigenpair of symmetric `b` by power iteration, orthogonal to `against`. */
function topEigen(b: number[][], n: number, against: number[][]): { val: number; vec: number[] } {
  // Deterministic start that is unlikely to be orthogonal to the dominant eigenvector.
  let v = Array.from({ length: n }, (_, i) => 1 + Math.sin(i * 12.9898 + 1) * 0.5);
  const project = (u: number[]) => {
    for (const q of against) {
      const dot = u.reduce((s, x, i) => s + x * ((q[i] as number) ?? 0), 0);
      for (let i = 0; i < n; i++) u[i] = (u[i] as number) - dot * ((q[i] as number) ?? 0);
    }
  };
  const norm = (u: number[]) => Math.sqrt(u.reduce((s, x) => s + x * x, 0));

  project(v);
  let nv = norm(v);
  if (nv < 1e-12) return { val: 0, vec: new Array<number>(n).fill(0) };
  v = v.map((x) => x / nv);

  // Shift by the Gershgorin bound so the dominant eigenvalue is the largest algebraic one.
  const shift = Math.max(...b.map((row) => row.reduce((s, x) => s + Math.abs(x), 0)));
  for (let it = 0; it < 500; it++) {
    const next = b.map(
      (row, i) => row.reduce((s, x, j) => s + x * (v[j] as number), 0) + shift * (v[i] as number),
    );
    project(next);
    nv = norm(next);
    if (nv < 1e-12) return { val: 0, vec: new Array<number>(n).fill(0) };
    const scaled = next.map((x) => x / nv);
    const delta = scaled.reduce((s, x, i) => s + Math.abs(x - (v[i] as number)), 0);
    v = scaled;
    if (delta < 1e-12) break;
  }
  const bv = b.map((row) => row.reduce((s, x, j) => s + x * (v[j] as number), 0));
  const val = v.reduce((s, x, i) => s + x * (bv[i] as number), 0);
  return { val: Number.isFinite(val) ? val : 0, vec: v };
}

/**
 * Confidence-weighted stress minimisation by per-point majorization: each point moves to the
 * weighted mean of where its neighbours say it should be.
 */
function refine(pts: Pt[], d: number[][], w: number[][], n: number) {
  for (let it = 0; it < REFINE_ITERATIONS; it++) {
    for (let i = 0; i < n; i++) {
      const pi = pts[i] as Pt;
      let sx = 0;
      let sy = 0;
      let sw = 0;
      for (let j = 0; j < n; j++) {
        const wij = (w[i] as number[])[j] as number;
        if (j === i || wij <= 0) continue;
        const pj = pts[j] as Pt;
        const dx = pi.x - pj.x;
        const dy = pi.y - pj.y;
        const len = Math.hypot(dx, dy);
        const dij = (d[i] as number[])[j] as number;
        // Coincident points have no direction; push along x.
        const ux = len > 1e-9 ? dx / len : 1;
        const uy = len > 1e-9 ? dy / len : 0;
        sx += wij * (pj.x + dij * ux);
        sy += wij * (pj.y + dij * uy);
        sw += wij;
      }
      if (sw > 0) pts[i] = { x: sx / sw, y: sy / sw };
    }
  }
}

/** Translate `pts[0]` to the origin, rotate `pts[1]` onto +x, mirror so the first off-axis Peer has y > 0. */
function toFrame(pts: Pt[]): Pt[] {
  const o = pts[0] as Pt;
  const a = pts[1] as Pt;
  const angle = Math.hypot(a.x - o.x, a.y - o.y) > 1e-9 ? Math.atan2(a.y - o.y, a.x - o.x) : 0;
  const cos = Math.cos(-angle);
  const sin = Math.sin(-angle);
  const rotated = pts.map(({ x, y }) => {
    const dx = x - o.x;
    const dy = y - o.y;
    return { x: dx * cos - dy * sin, y: dx * sin + dy * cos };
  });
  const firstOff = rotated.find((p) => Math.abs(p.y) > AXIS_EPS_CM);
  const flip = firstOff && firstOff.y < 0 ? -1 : 1;
  return rotated.map((p) => ({ x: p.x, y: flip * p.y }));
}
