import type { PeerId, Report } from "@beep-beep/protocol";
import { computeDistanceMatrix, DEFAULT_SPEED_OF_SOUND, type DistanceError } from "./distance";

/** One Round between two Peers placed a known distance apart. */
export interface CalibrationRound {
  a: PeerId;
  b: PeerId;
  /** Reports of `a` and `b`; each holds exactly one Detection per Emitter (`a`, `b`). */
  reports: readonly Report[];
  /** True distance between the two devices, in cm. */
  knownDistanceCm: number;
}

export interface CalibrationInput {
  rounds: readonly CalibrationRound[];
  /** Speed of sound in m/s. Defaults to {@link DEFAULT_SPEED_OF_SOUND}. */
  speedOfSound?: number;
}

/** Misfit of one Round after the solved Self-offsets are applied. */
export interface RoundResidual {
  /** Index into `rounds`. */
  round: number;
  a: PeerId;
  b: PeerId;
  /** Known distance minus the distance the solved offsets give, in cm. */
  residualCm: number;
}

/** Residuals of all Rounds of one unordered pair. */
export interface PairResidual {
  a: PeerId;
  b: PeerId;
  rounds: number;
  /** Mean residual in cm: a per-pair bias a per-device offset cannot remove. */
  meanCm: number;
  /** Root mean square of the residuals in cm. */
  rmsCm: number;
}

export interface CalibrationSolution {
  /** Least-squares Self-offset of each Peer, in cm. Not clamped; may come out negative. */
  selfOffsetsCm: Record<PeerId, number>;
  residuals: RoundResidual[];
  pairs: PairResidual[];
  /** Root mean square over all residuals, in cm. */
  rmsCm: number;
}

export type CalibrationError =
  | DistanceError
  | { kind: "no-rounds" }
  | { kind: "invalid-known-distance"; round: number }
  /** The Rounds don't pin every offset: e.g. only two Peers, or Peers not linked by a pair. */
  | { kind: "underdetermined" };

export type CalibrationResult =
  { ok: true; value: CalibrationSolution } | { ok: false; error: CalibrationError };

const fail = (error: CalibrationError): CalibrationResult => ({ ok: false, error });

/**
 * Solve every Peer's Self-offset at once, by least squares, from Rounds at known distances.
 *
 * Each Round gives D = m + (offset_a + offset_b) / 2, with m the offset-free BeepBeep distance.
 * So offset_a + offset_b = 2·(D − m) is one linear equation per Round; all of them together
 * are solved in the least-squares sense (normal equations). The offsets of all Peers are only
 * determined when the pairs link at least three Peers with an odd cycle (e.g. a triangle);
 * otherwise the result is `underdetermined`. Residuals show how well one offset per device
 * explains the data: a clearly non-zero mean residual for a pair calls for a per-pair correction.
 */
export function solveSelfOffsets(input: CalibrationInput): CalibrationResult {
  const c = input.speedOfSound ?? DEFAULT_SPEED_OF_SOUND;
  const rounds = input.rounds;
  if (rounds.length === 0) return fail({ kind: "no-rounds" });

  const ids: PeerId[] = [];
  const index = new Map<PeerId, number>();
  const idx = (id: PeerId): number => {
    let i = index.get(id);
    if (i === undefined) {
      i = ids.length;
      ids.push(id);
      index.set(id, i);
    }
    return i;
  };

  // y = 2·(D − m): what the two Self-offsets of the pair must add up to.
  const eqs: { i: number; j: number; y: number }[] = [];
  for (let r = 0; r < rounds.length; r++) {
    const round = rounds[r] as CalibrationRound;
    if (!Number.isFinite(round.knownDistanceCm) || round.knownDistanceCm < 0) {
      return fail({ kind: "invalid-known-distance", round: r });
    }
    const raw = computeDistanceMatrix({
      order: [round.a, round.b],
      reports: round.reports,
      selfOffsetsCm: { [round.a]: 0, [round.b]: 0 },
      speedOfSound: c,
    });
    if (!raw.ok) return fail(raw.error);
    const m = (raw.value[0] as { cm: number }).cm;
    eqs.push({ i: idx(round.a), j: idx(round.b), y: 2 * (round.knownDistanceCm - m) });
  }

  const n = ids.length;
  // Normal equations AᵀA x = Aᵀy, A having a 1 at the two Peers of each row.
  const m: number[][] = Array.from({ length: n }, () => new Array<number>(n + 1).fill(0));
  const row = (k: number) => m[k] as number[];
  for (const { i, j, y } of eqs) {
    row(i)[i] = (row(i)[i] as number) + 1;
    row(j)[j] = (row(j)[j] as number) + 1;
    row(i)[j] = (row(i)[j] as number) + 1;
    row(j)[i] = (row(j)[i] as number) + 1;
    row(i)[n] = (row(i)[n] as number) + y;
    row(j)[n] = (row(j)[n] as number) + y;
  }
  const x = gaussSolve(m, n);
  if (!x) return fail({ kind: "underdetermined" });

  const selfOffsetsCm: Record<PeerId, number> = {};
  for (const [id, i] of index) selfOffsetsCm[id] = x[i] as number;

  const residuals: RoundResidual[] = eqs.map((e, r) => {
    const round = rounds[r] as CalibrationRound;
    return {
      round: r,
      a: round.a,
      b: round.b,
      residualCm: (e.y - ((x[e.i] as number) + (x[e.j] as number))) / 2,
    };
  });

  const byPair = new Map<string, RoundResidual[]>();
  for (const res of residuals) {
    const [a, b] = res.a < res.b ? [res.a, res.b] : [res.b, res.a];
    const key = JSON.stringify([a, b]);
    byPair.set(key, [...(byPair.get(key) ?? []), res]);
  }
  const pairs: PairResidual[] = [...byPair].map(([key, list]) => {
    const [a, b] = JSON.parse(key) as [PeerId, PeerId];
    return { a, b, rounds: list.length, ...stats(list.map((l) => l.residualCm)) };
  });

  return {
    ok: true,
    value: {
      selfOffsetsCm,
      residuals,
      pairs,
      rmsCm: stats(residuals.map((r) => r.residualCm)).rmsCm,
    },
  };
}

function stats(values: number[]): { meanCm: number; rmsCm: number } {
  const n = values.length;
  const mean = values.reduce((s, v) => s + v, 0) / n;
  const rms = Math.sqrt(values.reduce((s, v) => s + v * v, 0) / n);
  return { meanCm: mean, rmsCm: rms };
}

/** Gauss-Jordan with partial pivoting on an n×(n+1) augmented matrix; null if singular. */
function gaussSolve(m: number[][], n: number): number[] | null {
  let scale = 0;
  for (const r of m) for (let k = 0; k < n; k++) scale = Math.max(scale, Math.abs(r[k] as number));
  const eps = 1e-9 * Math.max(scale, 1);
  for (let col = 0; col < n; col++) {
    let best = col;
    for (let r = col + 1; r < n; r++) {
      if (
        Math.abs((m[r] as number[])[col] as number) > Math.abs((m[best] as number[])[col] as number)
      )
        best = r;
    }
    if (Math.abs((m[best] as number[])[col] as number) < eps) return null;
    [m[col], m[best]] = [m[best] as number[], m[col] as number[]];
    const pivotRow = m[col] as number[];
    const pivot = pivotRow[col] as number;
    for (let k = col; k <= n; k++) pivotRow[k] = (pivotRow[k] as number) / pivot;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const target = m[r] as number[];
      const f = target[col] as number;
      if (f === 0) continue;
      for (let k = col; k <= n; k++)
        target[k] = (target[k] as number) - f * (pivotRow[k] as number);
    }
  }
  return m.map((r) => r[n] as number);
}
