import { describe, expect, test } from "bun:test";
import type { PairDistance } from "@beep-beep/protocol";
import { combineDistances } from "./combine";

const round = (cm: number, confidence = 0.8): PairDistance[] => [
  { a: "A", b: "B", cm, confidence },
];

describe("combineDistances", () => {
  test("takes the median, the spread and the agreement count of agreeing Rounds", () => {
    const [pair] = combineDistances([round(100), round(101), round(102)]);
    expect(pair).toMatchObject({ a: "A", b: "B", cm: 101, spreadCm: 1, agreeing: 3, rounds: 3 });
    expect(pair?.confidence).toBeCloseTo(0.8);
  });

  test("rejects one outlier in three and keeps the median of the rest", () => {
    const [pair] = combineDistances([round(100), round(140), round(101)]);
    expect(pair?.cm).toBe(101);
    expect(pair?.agreeing).toBe(2);
    expect(pair?.spreadCm).toBe(1);
    expect(pair?.confidence).toBeCloseTo(0.8 * (2 / 3));
  });

  test("rejects a pair when only one Round of three agrees with the median", () => {
    const [pair] = combineDistances([round(100), round(120), round(140)]);
    expect(pair).toMatchObject({ cm: null, agreeing: 1, rounds: 3, confidence: 0 });
    expect(pair?.spreadCm).toBe(20);
  });

  test("two disagreeing Rounds reject the pair", () => {
    expect(combineDistances([round(100), round(110)])[0]?.cm).toBeNull();
  });

  test("a single Round is accepted as is", () => {
    expect(combineDistances([round(123.4, 0.6)])).toEqual([
      { a: "A", b: "B", cm: 123.4, spreadCm: 0, agreeing: 1, rounds: 1, confidence: 0.6 },
    ]);
  });

  test("tolerance and minimum agreement are options", () => {
    const rounds = [round(100), round(104), round(150)];
    expect(combineDistances(rounds)[0]?.cm).toBe(null);
    expect(combineDistances(rounds, { toleranceCm: 5 })[0]?.cm).toBe(104);
    expect(combineDistances(rounds, { toleranceCm: 5, minAgreeing: 3 })[0]?.cm).toBe(null);
  });

  test("combines every pair separately, whatever the order of a and b", () => {
    const r = (ab: number, ac: number): PairDistance[] => [
      { a: "A", b: "B", cm: ab, confidence: 1 },
      { a: "A", b: "C", cm: ac, confidence: 1 },
    ];
    const swapped: PairDistance[] = [{ a: "B", b: "A", cm: 100, confidence: 1 }];
    const out = combineDistances([r(100, 50), r(100, 90), swapped, r(100, 51)]);
    expect(out.map((p) => [p.a, p.b, p.cm, p.rounds])).toEqual([
      ["A", "B", 100, 4],
      ["A", "C", 51, 3],
    ]);
  });

  test("ignores non-finite distances and handles no Rounds", () => {
    expect(combineDistances([])).toEqual([]);
    expect(combineDistances([round(Number.NaN), round(100), round(100)])[0]).toMatchObject({
      cm: 100,
      rounds: 2,
    });
  });
});
