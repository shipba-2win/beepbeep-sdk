import { describe, expect, test } from "bun:test";
import { fixtures } from "@beep-beep/protocol";
import { applyPairBias, pairBiasKey } from "./pair-bias";

describe("pairBiasKey", () => {
  test("sorts the two ids and joins them with |", () => {
    expect(pairBiasKey("p_b", "p_a")).toBe("p_a|p_b");
    expect(pairBiasKey("p_a", "p_b")).toBe("p_a|p_b");
  });
});

describe("applyPairBias", () => {
  const round = fixtures.roundResult;

  test("adds the signed bias to that pair only and solves the Layout again", () => {
    const bias = { [pairBiasKey("p_pixel", "p_laptop")]: -6 };

    const corrected = applyPairBias(round, bias);

    expect(corrected.distances.map((d) => d.cm)).toEqual([114, 98.5, 120.4]);
    expect(corrected.layout).not.toEqual(round.layout);
    const pixel = corrected.layout?.find((p) => p.peerId === "p_pixel");
    expect(pixel?.x).toBeCloseTo(114, 0);
    expect(round.distances[0]?.cm).toBe(120); // input untouched
  });

  test("returns the Round unchanged when no pair has a bias", () => {
    expect(applyPairBias(round, {})).toBe(round);
    expect(applyPairBias(round, { "p_x|p_y": 5 })).toBe(round);
  });

  test("leaves dropped pairs alone and keeps `dropped`", () => {
    const partial = fixtures.roundResultPartial;

    const corrected = applyPairBias(partial, { [pairBiasKey("p_laptop", "p_pixel")]: 4 });

    expect(corrected.distances).toHaveLength(1);
    expect(corrected.distances[0]?.cm).toBe(124);
    expect(corrected.dropped).toEqual(partial.dropped);
    expect(corrected.layout).toBeNull();
  });
});
