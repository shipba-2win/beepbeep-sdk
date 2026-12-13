import { describe, expect, test } from "bun:test";
import type { PairDistance, PeerId, RoundResult } from "@beep-beep/protocol";
import { measureRepeated } from "./repeat";

const [A, B, C] = ["p_a", "p_b", "p_c"] as PeerId[];
const d = (a: PeerId, b: PeerId, cm: number): PairDistance => ({ a, b, cm, confidence: 0.9 });
const round = (ab: number, i: number): RoundResult =>
  ({
    roundId: `r_${i}`,
    order: [A, B, C],
    distances: [
      d(A as PeerId, B as PeerId, ab),
      d(A as PeerId, C as PeerId, 73),
      d(B as PeerId, C as PeerId, 68),
    ],
    layout: null,
    reports: [],
    completedAt: i,
  }) as unknown as RoundResult;

describe("measureRepeated consistency", () => {
  test("drops a distance that breaks a triangle before combining", async () => {
    const values = [110, 319.6, 111];
    let i = 0;
    const result = await measureRepeated(
      { repeats: 3 },
      { runRound: async () => round(values[i] as number, i++) },
    );
    const ab = result.pairs.find((p) => p.a === A && p.b === B);
    expect(ab?.rounds).toBe(2);
    expect(ab?.cm).toBeCloseTo(110.5, 5);
    expect(result.inconsistent.map((r) => r.length)).toEqual([0, 1, 0]);
    expect(result.inconsistent[1]?.[0]).toMatchObject({ a: A, b: B, reason: "triangle", via: [C] });
  });

  test("consistency: false keeps every distance", async () => {
    const values = [110, 319.6, 111];
    let i = 0;
    const result = await measureRepeated(
      { repeats: 3, consistency: false },
      { runRound: async () => round(values[i] as number, i++) },
    );
    expect(result.pairs.find((p) => p.a === A && p.b === B)?.rounds).toBe(3);
    expect(result.inconsistent).toEqual([[], [], []]);
  });
});
