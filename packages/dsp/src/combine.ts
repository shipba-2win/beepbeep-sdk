import type { Confidence, PairDistance, PeerId } from "@beep-beep/protocol";

export interface CombineOptions {
  /** Rounds within this many cm of the median agree with it. Default 3. */
  toleranceCm?: number;
  /**
   * Rounds that must agree for a pair to get a distance. Default 2. Capped at the number of
   * Rounds that measured the pair, so a single Round is never rejected for being alone.
   */
  minAgreeing?: number;
}

/** One pair's Pair Distances from several Rounds, combined. */
export interface CombinedPairDistance {
  a: PeerId;
  b: PeerId;
  /** Median of the pair's distances over the Rounds, or null if the pair was rejected. */
  cm: number | null;
  /** Median absolute deviation from the median, in cm. 0 for a single Round. */
  spreadCm: number;
  /** Rounds within the tolerance of the median. */
  agreeing: number;
  /** Rounds that measured the pair. */
  rounds: number;
  /** Median Confidence of the agreeing Rounds, scaled by agreeing / rounds. 0 if rejected. */
  confidence: Confidence;
}

export const DEFAULT_AGREEMENT_TOLERANCE_CM = 3;
export const DEFAULT_MIN_AGREEING = 2;

function median(values: readonly number[]): number {
  const sorted = [...values].sort((x, y) => x - y);
  const mid = sorted.length >> 1;
  return sorted.length % 2
    ? (sorted[mid] as number)
    : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
}

const pairKey = (a: PeerId, b: PeerId): string => (a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`);

/**
 * Combine the Pair Distances of K Rounds robustly. Per unordered pair: the median distance, the
 * median absolute deviation, how many Rounds lie within `toleranceCm` of the median, and a
 * combined Confidence. A pair with fewer than `minAgreeing` agreeing Rounds gets `cm: null`.
 * Non-finite distances are ignored. Pairs come out in order of first appearance.
 *
 * Pure: no I/O, deterministic.
 */
export function combineDistances(
  rounds: readonly (readonly PairDistance[])[],
  options: CombineOptions = {},
): CombinedPairDistance[] {
  const tolerance = options.toleranceCm ?? DEFAULT_AGREEMENT_TOLERANCE_CM;
  const minAgreeing = options.minAgreeing ?? DEFAULT_MIN_AGREEING;
  const groups = new Map<string, { a: PeerId; b: PeerId; items: PairDistance[] }>();
  for (const round of rounds) {
    for (const d of round) {
      if (!Number.isFinite(d.cm)) continue;
      const key = pairKey(d.a, d.b);
      const group = groups.get(key) ?? { a: d.a, b: d.b, items: [] };
      group.items.push(d);
      groups.set(key, group);
    }
  }
  return [...groups.values()].map(({ a, b, items }) => {
    const mid = median(items.map((d) => d.cm));
    const spreadCm = median(items.map((d) => Math.abs(d.cm - mid)));
    const agreeing = items.filter((d) => Math.abs(d.cm - mid) <= tolerance);
    const accepted = agreeing.length >= Math.min(minAgreeing, items.length);
    const confidence = accepted
      ? (median(agreeing.map((d) => d.confidence)) * agreeing.length) / items.length
      : 0;
    return {
      a,
      b,
      cm: accepted ? mid : null,
      spreadCm,
      agreeing: agreeing.length,
      rounds: items.length,
      confidence,
    };
  });
}
