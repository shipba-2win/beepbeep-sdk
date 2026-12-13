import type { PairDistance, PeerId } from "@beep-beep/protocol";

export interface ConsistencyOptions {
  /**
   * A triangle may break the triangle inequality by this much (measurement noise) before its
   * longest side is flagged, in cm. Default 10.
   */
  toleranceCm?: number;
  /** Distances above this are flagged as implausible, in cm. Default 1000 (10 m). */
  maxRangeCm?: number;
}

export type InconsistencyReason = "out-of-range" | "triangle";

/** A Pair Distance that can't be right, and why. */
export interface InconsistentPair {
  a: PeerId;
  b: PeerId;
  cm: number;
  reason: InconsistencyReason;
  /** For `triangle`: the third Peer of the broken triangle(s). */
  via: PeerId[];
}

export const DEFAULT_CONSISTENCY_TOLERANCE_CM = 10;
export const DEFAULT_MAX_RANGE_CM = 1000;

const key = (a: PeerId, b: PeerId): string => (a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`);

/**
 * Pair Distances of one Round that can't all be true. A distance is flagged when it is
 * non-finite, negative or beyond `maxRangeCm`, or when it is the longest side of a triangle of
 * three measured pairs that is longer than the other two sides together (plus `toleranceCm`):
 * no placement of the three devices can produce it, so one detection behind it was wrong (often
 * a reflection or a lost block of samples). With 2 Peers only the range check applies.
 *
 * Pure: no I/O, deterministic. Pairs come out in input order.
 */
export function findInconsistentPairs(
  distances: readonly PairDistance[],
  options: ConsistencyOptions = {},
): InconsistentPair[] {
  const tolerance = options.toleranceCm ?? DEFAULT_CONSISTENCY_TOLERANCE_CM;
  const maxRange = options.maxRangeCm ?? DEFAULT_MAX_RANGE_CM;
  const byKey = new Map<string, PairDistance>();
  for (const d of distances) byKey.set(key(d.a, d.b), d);
  const peers = [...new Set(distances.flatMap((d) => [d.a, d.b]))];

  const flagged = new Map<string, InconsistentPair>();
  for (const d of distances) {
    if (!Number.isFinite(d.cm) || d.cm < 0 || d.cm > maxRange) {
      flagged.set(key(d.a, d.b), { a: d.a, b: d.b, cm: d.cm, reason: "out-of-range", via: [] });
    }
  }
  for (let i = 0; i < peers.length; i++) {
    for (let j = i + 1; j < peers.length; j++) {
      for (let k = j + 1; k < peers.length; k++) {
        const [p, q, r] = [peers[i], peers[j], peers[k]] as [PeerId, PeerId, PeerId];
        const sides = [byKey.get(key(p, q)), byKey.get(key(p, r)), byKey.get(key(q, r))];
        if (
          sides.some(
            (s) => s === undefined || flagged.get(key(s.a, s.b))?.reason === "out-of-range",
          )
        ) {
          continue;
        }
        const [s1, s2, s3] = (sides as PairDistance[]).sort((x, y) => y.cm - x.cm) as [
          PairDistance,
          PairDistance,
          PairDistance,
        ];
        if (s1.cm <= s2.cm + s3.cm + tolerance) continue;
        const third = [p, q, r].find((x) => x !== s1.a && x !== s1.b) as PeerId;
        const existing = flagged.get(key(s1.a, s1.b));
        if (existing) existing.via.push(third);
        else
          flagged.set(key(s1.a, s1.b), {
            a: s1.a,
            b: s1.b,
            cm: s1.cm,
            reason: "triangle",
            via: [third],
          });
      }
    }
  }
  return distances.flatMap((d) => {
    const f = flagged.get(key(d.a, d.b));
    return f ? [f] : [];
  });
}
