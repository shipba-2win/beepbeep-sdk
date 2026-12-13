import type { RepeatedMeasureResult } from "@beep-beep/sdk";

/** Rounds per Measure and Calibrate press. */
export const REPEATS = 3;

const round1 = (n: number): number => Math.round(n * 10) / 10;

/** Log entry for a repeated measure: each Round's distances, then the combined ones. */
export function describeRepeated(result: RepeatedMeasureResult) {
  const name = (id: string) => id.slice(0, 6);
  return {
    perRound: result.rounds.map((r, i) => ({
      round: i + 1,
      distancesCm: Object.fromEntries(
        r.distances.map((d) => [`${name(d.a)}-${name(d.b)}`, round1(d.cm)]),
      ),
    })),
    combined: result.pairs.map((p) => ({
      pair: `${name(p.a)}-${name(p.b)}`,
      cm: p.cm === null ? "rejected" : round1(p.cm),
      spreadCm: round1(p.spreadCm),
      agreeing: `${p.agreeing}/${p.rounds}`,
      confidence: Math.round(p.confidence * 100) / 100,
    })),
    skippedAborts: result.retries,
  };
}
