import {
  type CombinedPairDistance,
  type CombineOptions,
  type ConsistencyOptions,
  combineDistances,
  findInconsistentPairs,
  type InconsistentPair,
  layout,
} from "@beep-beep/dsp";
import type { DroppedPair, PairDistance, PeerId, Position, RoundResult } from "@beep-beep/protocol";
import { BeepBeepError, RoundAbortedError } from "./types";

/** Upper bound for `repeats`, so a typo can't keep every device beeping for minutes. */
export const MAX_REPEATS = 20;

/**
 * Layout of the Peers that appear in at least one of `distances` (in `order` order), or null
 * when fewer than 3 do. Same rule as `RoundResult.layout`, so a Round with dropped pairs gets a
 * Layout of the Peers it could still measure.
 */
export function layoutOf(
  order: readonly PeerId[],
  distances: readonly PairDistance[],
): Position[] | null {
  const seen = new Set(distances.flatMap((d) => [d.a, d.b]));
  return layout(
    order.filter((id) => seen.has(id)),
    distances,
  );
}

export interface MeasureOptions extends CombineOptions {
  /**
   * Run the Rounds over only these Peers (at least 2 distinct Ready Peers of the Session; this
   * device need not be one of them). Default: every Ready Peer. The server answers
   * `not-enough-peers` or `peer-not-found` for a bad subset.
   */
  peers?: PeerId[];
  /** Rounds to run back to back and combine by median. Default 1. */
  repeats?: number;
  /**
   * Aborted Rounds to skip and run again before giving up. Default `repeats - 1`. When it runs
   * out, the call rejects with the last abort.
   */
  maxRetries?: number;
  /**
   * Drop Pair Distances that can't be right before combining: beyond `maxRangeCm`, or the
   * longest side of an impossible triangle (3+ Peers). `false` keeps every distance. Default on.
   */
  consistency?: ConsistencyOptions | false;
}

/**
 * What {@link BeepBeepSession.measure} resolves with when given options. `distances` holds the
 * combined Pair Distance of every pair that was not rejected, with the combined Confidence, and
 * `layout` is solved from them. `roundId`, `order`, `reports` and `completedAt` are the last
 * Round's, except `dropped`: the pairs the server left out and that no Round measured.
 */
export interface RepeatedMeasureResult extends RoundResult {
  /** Every pair, including rejected ones (`cm: null`), with spread and agreement count. */
  pairs: CombinedPairDistance[];
  /** The Rounds that completed, in order. */
  rounds: RoundResult[];
  /** Aborted Rounds that were skipped. */
  retries: number;
  /** Per completed Round (same order as `rounds`), the Pair Distances dropped as inconsistent. */
  inconsistent: InconsistentPair[][];
}

export interface RepeatedMeasureHooks {
  /** Run one Round. Rejects with {@link RoundAbortedError} if it aborts. */
  runRound(): Promise<RoundResult>;
  /** Resolves when the next Round may be requested. */
  idle?(): Promise<void>;
}

export function validateMeasureOptions(options: MeasureOptions): {
  repeats: number;
  maxRetries: number;
} {
  const repeats = options.repeats ?? 1;
  if (!Number.isInteger(repeats) || repeats < 1 || repeats > MAX_REPEATS) {
    throw new BeepBeepError(
      "invalid-message",
      `repeats must be an integer from 1 to ${MAX_REPEATS}`,
    );
  }
  const maxRetries = options.maxRetries ?? repeats - 1;
  if (!Number.isInteger(maxRetries) || maxRetries < 0) {
    throw new BeepBeepError("invalid-message", "maxRetries must be a non-negative integer");
  }
  return { repeats, maxRetries };
}

/**
 * Run `repeats` Rounds back to back and combine their Pair Distances with `combineDistances`.
 * An aborted Round is skipped while retries remain; any other error, or the abort that exhausts
 * the budget, rejects the whole call.
 */
export async function measureRepeated(
  options: MeasureOptions,
  hooks: RepeatedMeasureHooks,
): Promise<RepeatedMeasureResult> {
  const { repeats, maxRetries } = validateMeasureOptions(options);
  const rounds: RoundResult[] = [];
  let retries = 0;
  let first = true;
  while (rounds.length < repeats) {
    if (!first) await hooks.idle?.();
    first = false;
    try {
      rounds.push(await hooks.runRound());
    } catch (error) {
      if (!(error instanceof RoundAbortedError) || retries >= maxRetries) throw error;
      retries++;
    }
  }
  const last = rounds[rounds.length - 1] as RoundResult;
  const inconsistent = rounds.map((r) =>
    options.consistency === false ? [] : findInconsistentPairs(r.distances, options.consistency),
  );
  const kept = rounds.map((r, i) => {
    const bad = inconsistent[i] as InconsistentPair[];
    return r.distances.filter((d) => !bad.some((f) => f.a === d.a && f.b === d.b));
  });
  const pairs = combineDistances(kept, {
    ...(options.toleranceCm === undefined ? {} : { toleranceCm: options.toleranceCm }),
    ...(options.minAgreeing === undefined ? {} : { minAgreeing: options.minAgreeing }),
  });
  const distances: PairDistance[] = pairs.flatMap((p) =>
    p.cm === null ? [] : [{ a: p.a, b: p.b, cm: p.cm, confidence: p.confidence }],
  );
  const { dropped: _lastDropped, ...rest } = last;
  const dropped = stillDropped(rounds, distances);
  return {
    ...rest,
    ...(dropped.length > 0 ? { dropped } : {}),
    distances,
    layout: layoutOf(last.order, distances),
    pairs,
    rounds,
    retries,
    inconsistent,
  };
}

/** Pairs some Round dropped that no Round measured; the latest reason wins. */
function stillDropped(
  rounds: readonly RoundResult[],
  distances: readonly PairDistance[],
): DroppedPair[] {
  const key = (a: PeerId, b: PeerId) => (a < b ? `${a}|${b}` : `${b}|${a}`);
  const measured = new Set(distances.map((d) => key(d.a, d.b)));
  const dropped = new Map<string, DroppedPair>();
  for (const round of rounds) {
    for (const d of round.dropped ?? []) {
      if (!measured.has(key(d.a, d.b))) dropped.set(key(d.a, d.b), d);
    }
  }
  return [...dropped.values()];
}
