import { describe, expect, test } from "bun:test";
import type { Report } from "@beep-beep/protocol";
import { type CalibrationRound, solveSelfOffsets } from "./calibration";
import { computeDistanceMatrix, DEFAULT_SPEED_OF_SOUND } from "./distance";

const SR = 48_000;
const TRUE_OFFSETS: Record<string, number> = { A: 12, B: 7, C: 20, D: 3 };

/** Reports a perfect detector would give for two devices `cm` apart with the true offsets. */
function round(a: string, b: string, cm: number, noiseCm = 0): CalibrationRound {
  const c = DEFAULT_SPEED_OF_SOUND;
  const travel = (m: number) => m / c;
  const tab = travel(cm / 100 + noiseCm / 100);
  const taa = travel((TRUE_OFFSETS[a] as number) / 100);
  const tbb = travel((TRUE_OFFSETS[b] as number) / 100);
  // a's recording starts at 0; a emits at 0.1 s, b emits 0.5 s later (in a's clock).
  // Each device measures the interval between the two chirps in its own recording.
  const emitA = 0.1;
  const emitB = 0.6;
  const ra: Report = {
    peerId: a,
    sampleRate: SR,
    detections: [
      { emitterId: a, sampleIndex: (emitA + taa) * SR, confidence: 0.9 },
      { emitterId: b, sampleIndex: (emitB + tab) * SR, confidence: 0.9 },
    ],
  };
  // b's recording starts 0.37 s earlier than a's emission frame: arbitrary shift.
  const shift = 0.37;
  const rb: Report = {
    peerId: b,
    sampleRate: SR,
    detections: [
      { emitterId: a, sampleIndex: (emitA + tab + shift) * SR, confidence: 0.9 },
      { emitterId: b, sampleIndex: (emitB + tbb + shift) * SR, confidence: 0.9 },
    ],
  };
  return { a, b, reports: [ra, rb], knownDistanceCm: cm };
}

describe("solveSelfOffsets", () => {
  test("recovers the offsets of 3 devices from Rounds at several distances", () => {
    const rounds: CalibrationRound[] = [];
    for (const cm of [50, 100, 200, 300]) {
      rounds.push(round("A", "B", cm), round("B", "C", cm), round("A", "C", cm));
    }
    const result = solveSelfOffsets({ rounds });
    if (!result.ok) throw new Error(JSON.stringify(result.error));
    for (const id of ["A", "B", "C"]) {
      // 48 kHz sampling at c = 343 m/s: fractional indices keep it exact to float error.
      expect(result.value.selfOffsetsCm[id]).toBeCloseTo(TRUE_OFFSETS[id] as number, 3);
    }
    for (const r of result.value.residuals) expect(Math.abs(r.residualCm)).toBeLessThan(1e-3);
    expect(result.value.pairs).toHaveLength(3);
    expect(result.value.rmsCm).toBeLessThan(1e-3);
  });

  test("the solved offsets reproduce the known distances through computeDistanceMatrix", () => {
    const rounds = [round("A", "B", 150), round("B", "C", 150), round("A", "C", 150)];
    const result = solveSelfOffsets({ rounds });
    if (!result.ok) throw new Error("solve failed");
    const r = rounds[0] as CalibrationRound;
    const d = computeDistanceMatrix({
      order: [r.a, r.b],
      reports: r.reports,
      selfOffsetsCm: result.value.selfOffsetsCm,
    });
    if (!d.ok) throw new Error("distance failed");
    expect(d.value[0]?.cm).toBeCloseTo(150, 3);
  });

  test("a per-pair error that one offset per device cannot explain leaves residuals", () => {
    const rounds: CalibrationRound[] = [];
    const ids = ["A", "B", "C", "D"];
    for (const cm of [100, 200]) {
      for (let i = 0; i < ids.length; i++) {
        for (let j = i + 1; j < ids.length; j++) {
          const a = ids[i] as string;
          const b = ids[j] as string;
          // The A-C pair reads 10 cm long at every distance.
          rounds.push(round(a, b, cm, a === "A" && b === "C" ? 10 : 0));
        }
      }
    }
    const result = solveSelfOffsets({ rounds });
    if (!result.ok) throw new Error("solve failed");
    expect(result.value.pairs).toHaveLength(6);
    expect(result.value.rmsCm).toBeGreaterThan(0.5);
    const ac = result.value.pairs.find((p) => p.a === "A" && p.b === "C");
    // The biased pair is the one the fit misses most, with the sign of its error.
    expect(ac?.meanCm).toBeLessThan(-2);
    expect(ac?.rounds).toBe(2);
  });

  test("two devices alone cannot be split into two offsets", () => {
    const result = solveSelfOffsets({ rounds: [round("A", "B", 100), round("A", "B", 200)] });
    expect(result).toEqual({ ok: false, error: { kind: "underdetermined" } });
  });

  test("rejects empty input, bad distances and bad reports", () => {
    expect(solveSelfOffsets({ rounds: [] })).toEqual({ ok: false, error: { kind: "no-rounds" } });
    const bad = { ...round("A", "B", 100), knownDistanceCm: -1 };
    expect(solveSelfOffsets({ rounds: [bad] })).toEqual({
      ok: false,
      error: { kind: "invalid-known-distance", round: 0 },
    });
    const broken = { ...round("A", "B", 100), reports: [] };
    expect(solveSelfOffsets({ rounds: [broken] }).ok).toBe(false);
  });
});
