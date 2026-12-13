import {
  type CombinedPairDistance,
  type CombineOptions,
  type ConsistencyOptions,
  combineDistances,
  findInconsistentPairs,
  type InconsistentPair,
  layout,
} from "@beep-beep/dsp";
import type { PairDistance, RoundResult } from "@beep-beep/protocol";
import { BeepBeepError, RoundAbortedError } from "./types";

/** Upper bound for `repeats`, so a typo can't keep every device beeping for minutes. */
export const MAX_REPEATS = 20;

export interface MeasureOptions extends CombineOptions {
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
 * Round's.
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
  return {
    ...last,
    distances,
    layout: layout(last.order, distances),
    pairs,
    rounds,
    retries,
    inconsistent,
  };
}
