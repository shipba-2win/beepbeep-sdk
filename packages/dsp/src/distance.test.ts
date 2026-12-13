import { describe, expect, test } from "bun:test";
import type { PeerId, Report } from "@beep-beep/protocol";
import {
  computeDistanceMatrix,
  DEFAULT_SPEED_OF_SOUND,
  type DistanceMatrixInput,
  solveSelfOffset,
} from "./distance";

interface ScenePeer {
  id: PeerId;
  /** Position in metres. */
  x: number;
  y: number;
  sampleRate: number;
  selfOffsetCm: number;
}

const SLOT_S = 0.5;

/** Synthesizes each Peer's Report from known positions, as a perfect detector would. */
function synthesize(peers: ScenePeer[], speedOfSound = DEFAULT_SPEED_OF_SOUND): Report[] {
  const dist = (p: ScenePeer, q: ScenePeer) => Math.hypot(p.x - q.x, p.y - q.y);
  return peers.map((rec, recIndex) => {
    // Each recording starts at an arbitrary, different time and has its own hardware latency.
    const recordingStartS = -0.1 - recIndex * 0.037;
    return {
      peerId: rec.id,
      sampleRate: rec.sampleRate,
      detections: peers.map((emitter, slot) => {
        const travelM = emitter === rec ? rec.selfOffsetCm / 100 : dist(emitter, rec);
        const arrivalS = slot * SLOT_S + 0.012 * (slot + 1) + travelM / speedOfSound;
        return {
          emitterId: emitter.id,
          sampleIndex: (arrivalS - recordingStartS) * rec.sampleRate,
          confidence: 0.9,
        };
      }),
    };
  });
}

function input(peers: ScenePeer[], reports: Report[]): DistanceMatrixInput {
  return {
    order: peers.map((p) => p.id),
    reports,
    selfOffsetsCm: Object.fromEntries(peers.map((p) => [p.id, p.selfOffsetCm])),
  };
}

function expectDistances(peers: ScenePeer[], reports: Report[], speedOfSound?: number) {
  const result = computeDistanceMatrix(
    speedOfSound === undefined ? input(peers, reports) : { ...input(peers, reports), speedOfSound },
  );
  if (!result.ok) throw new Error(`unexpected error ${JSON.stringify(result.error)}`);
  const n = peers.length;
  expect(result.value).toHaveLength((n * (n - 1)) / 2);
  for (const pair of result.value) {
    const a = peers.find((p) => p.id === pair.a) as ScenePeer;
    const b = peers.find((p) => p.id === pair.b) as ScenePeer;
    const expectedCm = Math.hypot(a.x - b.x, a.y - b.y) * 100;
    expect(Math.abs(pair.cm - expectedCm)).toBeLessThan(1);
  }
  return result.value;
}

const two: ScenePeer[] = [
  { id: "a", x: 0, y: 0, sampleRate: 48_000, selfOffsetCm: 12 },
  { id: "b", x: 1.7, y: 0, sampleRate: 48_000, selfOffsetCm: 9 },
];

const four: ScenePeer[] = [
  { id: "a", x: 0, y: 0, sampleRate: 48_000, selfOffsetCm: 10 },
  { id: "b", x: 2.1, y: 0.3, sampleRate: 48_000, selfOffsetCm: 14 },
  { id: "c", x: 0.8, y: 2.4, sampleRate: 48_000, selfOffsetCm: 8 },
  { id: "d", x: 2.9, y: 1.9, sampleRate: 48_000, selfOffsetCm: 11 },
];

describe("computeDistanceMatrix", () => {
  test("2 Peers at a known distance are within 1 cm", () => {
    const [pair] = expectDistances(two, synthesize(two));
    expect(pair).toMatchObject({ a: "a", b: "b" });
  });

  test("4 Peers give every Pair Distance within 1 cm", () => {
    expectDistances(four, synthesize(four));
  });

  test("mixed 44.1 kHz and 48 kHz Peers give correct distances", () => {
    const mixed = four.map((p, i) => ({ ...p, sampleRate: i % 2 === 0 ? 44_100 : 48_000 }));
    expectDistances(mixed, synthesize(mixed));
    const pair = mixed.map((p, i) => ({ ...p, sampleRate: i === 0 ? 44_100 : 48_000 })).slice(0, 2);
    expectDistances(pair, synthesize(pair));
  });

  test("applies both Self-offsets as (offset_a + offset_b) / 2", () => {
    const reports = synthesize(two);
    const base = computeDistanceMatrix({ ...input(two, reports), selfOffsetsCm: { a: 0, b: 0 } });
    const withOffsets = computeDistanceMatrix(input(two, reports));
    if (!base.ok || !withOffsets.ok) throw new Error("expected ok");
    expect((withOffsets.value[0]?.cm ?? 0) - (base.value[0]?.cm ?? 0)).toBeCloseTo((12 + 9) / 2, 6);
  });

  test("applies the configured speed of sound as c / 2", () => {
    const c = 331;
    expectDistances(four, synthesize(four, c), c);
    const reports = synthesize(four);
    const def = computeDistanceMatrix(input(four, reports));
    const cold = computeDistanceMatrix({ ...input(four, reports), speedOfSound: 331 });
    if (!def.ok || !cold.ok) throw new Error("expected ok");
    // With zero offsets the distance scales linearly with c.
    const zero = { a: 0, b: 0, c: 0, d: 0 };
    const d0 = computeDistanceMatrix({ ...input(four, reports), selfOffsetsCm: zero });
    const c0 = computeDistanceMatrix({
      ...input(four, reports),
      selfOffsetsCm: zero,
      speedOfSound: 331,
    });
    if (!d0.ok || !c0.ok) throw new Error("expected ok");
    expect((c0.value[0]?.cm ?? 0) / (d0.value[0]?.cm ?? 1)).toBeCloseTo(331 / 343, 9);
  });

  test("pair Confidence is the lowest of the four Detections used", () => {
    const reports = synthesize(four);
    const det = reports[2]?.detections[1];
    if (!det) throw new Error("fixture");
    det.confidence = 0.31; // peer c hearing emitter b
    const result = computeDistanceMatrix(input(four, reports));
    if (!result.ok) throw new Error("expected ok");
    const find = (a: string, b: string) => result.value.find((p) => p.a === a && p.b === b);
    expect(find("b", "c")?.confidence).toBe(0.31);
    expect(find("a", "b")?.confidence).toBe(0.9);
  });

  test("a missing Detection is an error, not a distance", () => {
    const reports = synthesize(four);
    reports[1]?.detections.splice(2, 1);
    expect(computeDistanceMatrix(input(four, reports))).toEqual({
      ok: false,
      error: { kind: "missing-detection", peerId: "b", emitterId: "c" },
    });
  });

  test("an extra Detection from an unknown Emitter is an error", () => {
    const reports = synthesize(four);
    reports[0]?.detections.push({ emitterId: "ghost", sampleIndex: 10, confidence: 0.9 });
    expect(computeDistanceMatrix(input(four, reports))).toEqual({
      ok: false,
      error: { kind: "extra-detection", peerId: "a", emitterId: "ghost" },
    });
  });

  test("a duplicate Detection for one Emitter is an error", () => {
    const reports = synthesize(four);
    const dup = reports[3]?.detections[0];
    if (!dup) throw new Error("fixture");
    reports[3]?.detections.push({ ...dup });
    const result = computeDistanceMatrix(input(four, reports));
    expect(result).toEqual({
      ok: false,
      error: { kind: "duplicate-detection", peerId: "d", emitterId: "a" },
    });
  });

  test("a missing or unexpected Report is an error", () => {
    const reports = synthesize(four);
    expect(computeDistanceMatrix(input(four, reports.slice(0, 3)))).toEqual({
      ok: false,
      error: { kind: "missing-report", peerId: "d" },
    });
    const extra = [...reports, { peerId: "z", sampleRate: 48_000, detections: [] }];
    expect(computeDistanceMatrix(input(four, extra))).toEqual({
      ok: false,
      error: { kind: "unexpected-report", peerId: "z" },
    });
  });

  test("rejects fewer than 2 Peers, missing Self-offsets and bad speed of sound", () => {
    const reports = synthesize(two);
    expect(computeDistanceMatrix({ ...input(two, reports), order: ["a"] }).ok).toBe(false);
    expect(computeDistanceMatrix({ ...input(two, reports), selfOffsetsCm: { a: 1 } })).toEqual({
      ok: false,
      error: { kind: "missing-self-offset", peerId: "b" },
    });
    expect(computeDistanceMatrix({ ...input(two, reports), speedOfSound: 0 })).toEqual({
      ok: false,
      error: { kind: "invalid-speed-of-sound" },
    });
  });
});

describe("solveSelfOffset", () => {
  test("recovers a known Self-offset from a Round at a known distance", () => {
    const reports = synthesize(two);
    const result = solveSelfOffset({
      peerId: "a",
      otherId: "b",
      reports,
      knownDistanceCm: 170,
      otherSelfOffsetCm: 9,
    });
    if (!result.ok) throw new Error("expected ok");
    expect(Math.abs(result.value - 12)).toBeLessThan(0.5);
  });

  test("recovers the offset with mixed sample rates and another speed of sound", () => {
    const mixed = [
      { ...two[0], sampleRate: 44_100, selfOffsetCm: 17 },
      { ...two[1], sampleRate: 48_000 },
    ] as ScenePeer[];
    const result = solveSelfOffset({
      peerId: "a",
      otherId: "b",
      reports: synthesize(mixed, 340),
      knownDistanceCm: 170,
      otherSelfOffsetCm: 9,
      speedOfSound: 340,
    });
    if (!result.ok) throw new Error("expected ok");
    expect(Math.abs(result.value - 17)).toBeLessThan(0.5);
  });

  test("solved offset feeds back into computeDistanceMatrix", () => {
    const reports = synthesize(two);
    const solved = solveSelfOffset({
      peerId: "b",
      otherId: "a",
      reports,
      knownDistanceCm: 170,
      otherSelfOffsetCm: 12,
    });
    if (!solved.ok) throw new Error("expected ok");
    const matrix = computeDistanceMatrix({
      order: ["a", "b"],
      reports,
      selfOffsetsCm: { a: 12, b: solved.value },
    });
    if (!matrix.ok) throw new Error("expected ok");
    expect(matrix.value[0]?.cm).toBeCloseTo(170, 6);
  });

  test("missing Detections are an error", () => {
    const reports = synthesize(two);
    reports[0]?.detections.pop();
    expect(
      solveSelfOffset({
        peerId: "a",
        otherId: "b",
        reports,
        knownDistanceCm: 170,
        otherSelfOffsetCm: 9,
      }),
    ).toEqual({ ok: false, error: { kind: "missing-detection", peerId: "a", emitterId: "b" } });
  });
});
