import { describe, expect, test } from "bun:test";
import type { PairDistance, PeerId } from "@beep-beep/protocol";
import { findInconsistentPairs } from "./consistency";

const d = (a: string, b: string, cm: number): PairDistance => ({
  a: a as PeerId,
  b: b as PeerId,
  cm,
  confidence: 0.9,
});

describe("findInconsistentPairs", () => {
  test("a consistent triangle has no flags, collinear included", () => {
    expect(findInconsistentPairs([d("A", "B", 100), d("A", "C", 60), d("B", "C", 50)])).toEqual([]);
    expect(findInconsistentPairs([d("A", "B", 100), d("A", "C", 60), d("B", "C", 40)])).toEqual([]);
  });

  test("flags the longest side of a broken triangle (a real-device Round: 319.6, 73.5, 68.4)", () => {
    const flags = findInconsistentPairs([d("A", "B", 319.6), d("A", "C", 73.5), d("B", "C", 68.4)]);
    expect(flags).toEqual([
      { a: "A" as PeerId, b: "B" as PeerId, cm: 319.6, reason: "triangle", via: ["C" as PeerId] },
    ]);
  });

  test("noise within the tolerance is not flagged", () => {
    expect(findInconsistentPairs([d("A", "B", 108), d("A", "C", 60), d("B", "C", 40)])).toEqual([]);
    expect(
      findInconsistentPairs([d("A", "B", 112), d("A", "C", 60), d("B", "C", 40)]),
    ).toHaveLength(1);
    expect(
      findInconsistentPairs([d("A", "B", 112), d("A", "C", 60), d("B", "C", 40)], {
        toleranceCm: 15,
      }),
    ).toEqual([]);
  });

  test("flags implausible ranges (a real-device Round: 1480.7 and 1431.1 next to 79.6)", () => {
    const flags = findInconsistentPairs([
      d("A", "B", 79.6),
      d("A", "C", 1480.7),
      d("B", "C", 1431.1),
    ]);
    expect(flags.map((f) => [f.a, f.b, f.reason])).toEqual([
      ["A", "C", "out-of-range"],
      ["B", "C", "out-of-range"],
    ]);
    expect(
      findInconsistentPairs([d("A", "B", Number.NaN), d("A", "C", -5)]).map((f) => f.reason),
    ).toEqual(["out-of-range", "out-of-range"]);
  });

  test("with 2 Peers only the range check applies", () => {
    expect(findInconsistentPairs([d("A", "B", 323)])).toEqual([]);
    expect(findInconsistentPairs([d("A", "B", 323)], { maxRangeCm: 300 })).toHaveLength(1);
  });

  test("4 Peers: one bad pair is flagged once, with every triangle it breaks", () => {
    // A, B, C, D on a 100 x 100 cm square (diagonals 141.4); A-B misread as 400.
    const flags = findInconsistentPairs([
      d("A", "B", 400),
      d("A", "C", 141.4),
      d("A", "D", 100),
      d("B", "C", 100),
      d("B", "D", 141.4),
      d("C", "D", 100),
    ]);
    expect(flags).toHaveLength(1);
    expect(flags[0]?.via.sort()).toEqual(["C", "D"]);
  });
});
