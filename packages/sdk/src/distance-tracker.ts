import { type ConsistencyOptions, findInconsistentPairs } from "@beep-beep/dsp";
import type { PairDistance, PeerId, RoundResult } from "@beep-beep/protocol";
import { Emitter } from "./emitter";

export interface DistanceTrackerOptions {
  /** Accepted raw values kept per pair for the median and spread. Default 7. */
  windowSize?: number;
  /** An outlier is farther than `max(minGateCm, gateSpreads * spread)` from the median. Default 5 cm. */
  minGateCm?: number;
  /** Gate width in spreads (robust standard deviations of the window). Default 3. */
  gateSpreads?: number;
  /**
   * Consecutive rejected values that agree with each other are taken as a real move: the pair
   * jumps to them. So a pair that moved is followed within this many Rounds. Default 3.
   */
  followRounds?: number;
  /** Expected noise of one raw distance, cm (1 sigma). Default 2. */
  measurementNoiseCm?: number;
  /** How far a moving device may drift between Rounds, cm (1 sigma). Raise it for moving devices. Default 0.25. */
  processNoiseCm?: number;
  /** A pair is stale after this long without an accepted value, ms. Default 5000. */
  staleAfterMs?: number;
  /** Clock in ms. Default `Date.now`. Injectable for tests. */
  now?: () => number;
  /**
   * Ignore Pair Distances that can't be right (beyond `maxRangeCm`, or the longest side of an
   * impossible triangle) before they reach the filter. `false` takes every distance. Default on.
   */
  consistency?: ConsistencyOptions | false;
}

/** What the tracker knows about one pair. `a` and `b` are in the order they were first seen. */
export interface PairTrack {
  a: PeerId;
  b: PeerId;
  /** Smoothed distance, cm. Frozen at its last value while `stale`. */
  smoothedCm: number;
  /** Latest raw distance, cm, accepted or not. */
  lastRawCm: number;
  /** Robust standard deviation of the recent accepted raw values, cm. 0 until 2 samples. */
  spreadCm: number;
  /** Accepted samples so far (since the pair was last started or went stale). */
  samples: number;
  /** Raw values rejected as outliers so far. */
  rejected: number;
  /** ms since the last accepted sample. */
  ageMs: number;
  /** No accepted sample for `staleAfterMs`: `smoothedCm` is old, not live. */
  stale: boolean;
}

export type DistanceTrackerEvents = {
  /** A pair's smoothed distance changed. */
  change: PairTrack;
  /** A pair just went stale (reported once per pair, until it gets a new accepted sample). */
  stale: PairTrack;
};

export interface DistanceTracker {
  /** Feed one Round's Distance Matrix. Returns the tracks of the pairs it contained. */
  update(round: Pick<RoundResult, "distances">, atMs?: number): PairTrack[];
  get(a: PeerId, b: PeerId): PairTrack | undefined;
  /** All pairs, with fresh `ageMs` and `stale`. */
  pairs(): PairTrack[];
  /** Flag pairs that went stale and emit `stale` for each new one. Call on a timer for a live UI. */
  sweep(): PairTrack[];
  on<E extends keyof DistanceTrackerEvents>(
    event: E,
    handler: (payload: DistanceTrackerEvents[E]) => void,
  ): () => void;
  /** Forget one pair, or all when called without arguments. */
  reset(a?: PeerId, b?: PeerId): void;
}

interface PairState {
  a: PeerId;
  b: PeerId;
  window: number[];
  smoothed: number;
  variance: number;
  lastRaw: number;
  samples: number;
  rejected: number;
  streak: number[];
  lastAcceptedAt: number;
  staleReported: boolean;
}

const median = (values: readonly number[]): number => {
  const s = [...values].sort((x, y) => x - y);
  const mid = s.length >> 1;
  return s.length % 2 ? (s[mid] as number) : ((s[mid - 1] as number) + (s[mid] as number)) / 2;
};

/** Robust standard deviation from the median absolute deviation. */
const spreadOf = (values: readonly number[]): number => {
  if (values.length < 2) return 0;
  const m = median(values);
  return 1.4826 * median(values.map((v) => Math.abs(v - m)));
};

const keyOf = (a: PeerId, b: PeerId): string => (a < b ? `${a}|${b}` : `${b}|${a}`);

/**
 * Per-pair distance tracker: turns the jumpy raw distance of each Round into a stable value.
 * Pure, no I/O. A raw value far from the recent median is rejected as an outlier, accepted
 * values go through a 1D Kalman filter. If several rejected values agree, the pair really
 * moved and the filter restarts there.
 */
export function createDistanceTracker(options: DistanceTrackerOptions = {}): DistanceTracker {
  const windowSize = Math.max(3, options.windowSize ?? 7);
  const minGateCm = options.minGateCm ?? 5;
  const gateSpreads = options.gateSpreads ?? 3;
  const followRounds = Math.max(2, options.followRounds ?? 3);
  const r = (options.measurementNoiseCm ?? 2) ** 2;
  const q = (options.processNoiseCm ?? 0.25) ** 2;
  const staleAfterMs = options.staleAfterMs ?? 5000;
  const now = options.now ?? Date.now;
  const consistency = options.consistency;

  const emitter = new Emitter<DistanceTrackerEvents>();
  const pairs = new Map<string, PairState>();

  const snapshot = (p: PairState, at: number): PairTrack => {
    const ageMs = at - p.lastAcceptedAt;
    return {
      a: p.a,
      b: p.b,
      smoothedCm: p.smoothed,
      lastRawCm: p.lastRaw,
      spreadCm: spreadOf(p.window),
      samples: p.samples,
      rejected: p.rejected,
      ageMs,
      stale: ageMs > staleAfterMs,
    };
  };

  const start = (p: PairState, values: number[], at: number): void => {
    p.window = values.slice(-windowSize);
    p.smoothed = median(values);
    p.variance = r;
    p.samples = values.length;
    p.streak = [];
    p.lastAcceptedAt = at;
    p.staleReported = false;
  };

  const sweep = (): PairTrack[] => {
    const at = now();
    const fresh: PairTrack[] = [];
    for (const p of pairs.values()) {
      const track = snapshot(p, at);
      if (track.stale && !p.staleReported) {
        p.staleReported = true;
        fresh.push(track);
        emitter.emit("stale", track);
      }
    }
    return fresh;
  };

  const ingest = ({ a, b, cm }: PairDistance, at: number): PairTrack | undefined => {
    if (!Number.isFinite(cm)) return undefined;
    const key = keyOf(a, b);
    let p = pairs.get(key);
    if (!p) {
      p = {
        a,
        b,
        window: [],
        smoothed: cm,
        variance: r,
        lastRaw: cm,
        samples: 0,
        rejected: 0,
        streak: [],
        lastAcceptedAt: at,
        staleReported: false,
      };
      pairs.set(key, p);
      start(p, [cm], at);
      emitter.emit("change", snapshot(p, at));
      return snapshot(p, at);
    }
    p.lastRaw = cm;
    const before = p.smoothed;

    if (at - p.lastAcceptedAt > staleAfterMs) {
      // Unobserved for too long: the old value says nothing about where the pair is now.
      start(p, [cm], at);
    } else {
      const gate = Math.max(minGateCm, gateSpreads * spreadOf(p.window));
      if (Math.abs(cm - median(p.window)) <= gate) {
        p.streak = [];
        p.window.push(cm);
        if (p.window.length > windowSize) p.window.shift();
        p.variance += q;
        const gain = p.variance / (p.variance + r);
        p.smoothed += gain * (cm - p.smoothed);
        p.variance *= 1 - gain;
        p.samples++;
        p.lastAcceptedAt = at;
        p.staleReported = false;
      } else {
        p.rejected++;
        // Rejected values that agree with each other are a move, not noise.
        p.streak = p.streak.filter((v) => Math.abs(v - cm) <= gate);
        p.streak.push(cm);
        if (p.streak.length >= followRounds) start(p, p.streak, at);
      }
    }
    const track = snapshot(p, at);
    if (p.smoothed !== before) emitter.emit("change", track);
    return track;
  };

  return {
    update(round, atMs) {
      const at = atMs ?? now();
      sweep();
      const out: PairTrack[] = [];
      const bad = consistency === false ? [] : findInconsistentPairs(round.distances, consistency);
      for (const d of round.distances) {
        if (bad.some((f) => f.a === d.a && f.b === d.b)) continue;
        const t = ingest(d, at);
        if (t) out.push(t);
      }
      return out;
    },
    get(a, b) {
      const p = pairs.get(keyOf(a, b));
      return p && snapshot(p, now());
    },
    pairs() {
      const at = now();
      return [...pairs.values()].map((p) => snapshot(p, at));
    },
    sweep,
    on: (event, handler) => emitter.on(event, handler),
    reset(a, b) {
      if (a && b) pairs.delete(keyOf(a, b));
      else pairs.clear();
    },
  };
}
