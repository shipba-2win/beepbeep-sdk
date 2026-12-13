import { describe, expect, test } from "bun:test";
import type { PairDistance, Position } from "@beep-beep/protocol";
import { layout } from "./layout";

type Pt = { x: number; y: number };

function distancesOf(ids: string[], pts: Pt[], conf = 1): PairDistance[] {
  const out: PairDistance[] = [];
  for (let i = 0; i < ids.length; i++) {
    for (let j = i + 1; j < ids.length; j++) {
      const a = pts[i] as Pt;
      const b = pts[j] as Pt;
      out.push({
        a: ids[i] as string,
        b: ids[j] as string,
        cm: Math.hypot(a.x - b.x, a.y - b.y),
        confidence: conf,
      });
    }
  }
  return out;
}

/** Best rigid (rotation/translation/optional mirror) fit of `got` onto `truth`; max residual. */
function rigidResidual(got: Pt[], truth: Pt[]): number {
  let best = Number.POSITIVE_INFINITY;
  for (const m of [1, -1]) {
    const g = got.map((p) => ({ x: p.x, y: m * p.y }));
    const n = g.length;
    const gc = { x: g.reduce((s, p) => s + p.x, 0) / n, y: g.reduce((s, p) => s + p.y, 0) / n };
    const tc = {
      x: truth.reduce((s, p) => s + p.x, 0) / n,
      y: truth.reduce((s, p) => s + p.y, 0) / n,
    };
    let sin = 0;
    let cos = 0;
    for (let i = 0; i < n; i++) {
      const a = { x: (g[i] as Pt).x - gc.x, y: (g[i] as Pt).y - gc.y };
      const b = { x: (truth[i] as Pt).x - tc.x, y: (truth[i] as Pt).y - tc.y };
      cos += a.x * b.x + a.y * b.y;
      sin += a.x * b.y - a.y * b.x;
    }
    const th = Math.atan2(sin, cos);
    let worst = 0;
    for (let i = 0; i < n; i++) {
      const a = { x: (g[i] as Pt).x - gc.x, y: (g[i] as Pt).y - gc.y };
      const x = a.x * Math.cos(th) - a.y * Math.sin(th) + tc.x;
      const y = a.x * Math.sin(th) + a.y * Math.cos(th) + tc.y;
      worst = Math.max(worst, Math.hypot(x - (truth[i] as Pt).x, y - (truth[i] as Pt).y));
    }
    best = Math.min(best, worst);
  }
  return best;
}

function allFinite(l: Position[] | null) {
  expect(l).not.toBeNull();
  for (const p of l as Position[]) {
    expect(Number.isFinite(p.x)).toBe(true);
    expect(Number.isFinite(p.y)).toBe(true);
  }
}

const ids = ["a", "b", "c", "d"];
const truth: Pt[] = [
  { x: 120, y: 340 },
  { x: 40, y: -60 },
  { x: 380, y: 90 },
  { x: -150, y: 10 },
];

describe("layout", () => {
  test("recovers a 4-Peer scene within 2 cm up to a rigid transform", () => {
    const l = layout(ids, distancesOf(ids, truth)) as Position[];
    expect(rigidResidual(l, truth)).toBeLessThan(2);
  });

  test("recovers within 2 cm with ±1 cm distance noise", () => {
    let seed = 7;
    const rnd = () => {
      seed = (seed * 16807) % 2147483647;
      return seed / 2147483647 - 0.5;
    };
    const noisy = distancesOf(ids, truth).map((p) => ({ ...p, cm: p.cm + 2 * rnd() }));
    const l = layout(ids, noisy) as Position[];
    expect(rigidResidual(l, truth)).toBeLessThan(2);
  });

  test("returns peerIds in order", () => {
    const l = layout(ids, distancesOf(ids, truth)) as Position[];
    expect(l.map((p) => p.peerId)).toEqual(ids);
  });

  test("output is in the documented frame (origin, +x axis, y > 0)", () => {
    for (const mirror of [1, -1]) {
      const pts = truth.map((p) => ({ x: p.x, y: mirror * p.y }));
      const l = layout(ids, distancesOf(ids, pts)) as Position[];
      expect(l[0]?.x).toBeCloseTo(0, 6);
      expect(l[0]?.y).toBeCloseTo(0, 6);
      expect(l[1]?.y).toBeCloseTo(0, 6);
      expect(l[1]?.x).toBeGreaterThan(0);
      // Truth has c off the a-b axis, so it is the first off-axis Peer.
      expect(l[2]?.y).toBeGreaterThan(0);
    }
  });

  test("first off-axis Peer gets y > 0 when order[2] is on the axis", () => {
    const pts = [
      { x: 0, y: 0 },
      { x: 100, y: 0 },
      { x: 200, y: 0 },
      { x: 50, y: -80 },
    ];
    const l = layout(ids, distancesOf(ids, pts)) as Position[];
    expect(l[3]?.y).toBeGreaterThan(0);
  });

  test("returns null for 0, 1 and 2 Peers", () => {
    expect(layout([], [])).toBeNull();
    expect(layout(["a"], [])).toBeNull();
    expect(layout(["a", "b"], [{ a: "a", b: "b", cm: 100, confidence: 1 }])).toBeNull();
  });

  test("3 Peers give a triangle", () => {
    const pts = truth.slice(0, 3);
    const l = layout(ids.slice(0, 3), distancesOf(ids.slice(0, 3), pts)) as Position[];
    expect(rigidResidual(l, pts)).toBeLessThan(0.01);
  });

  test("collinear Peers give finite positions on the x axis", () => {
    const pts = [0, 100, 250, 400].map((x) => ({ x, y: 0 }));
    const l = layout(ids, distancesOf(ids, pts));
    allFinite(l);
    expect(rigidResidual(l as Position[], pts)).toBeLessThan(2);
  });

  test("all-zero distances give finite positions", () => {
    const zero = distancesOf(
      ids,
      ids.map(() => ({ x: 5, y: 5 })),
    );
    allFinite(layout(ids, zero));
  });

  test("triangle-inequality violations give finite positions", () => {
    const bad: PairDistance[] = [
      { a: "a", b: "b", cm: 100, confidence: 1 },
      { a: "b", b: "c", cm: 100, confidence: 1 },
      { a: "a", b: "c", cm: 900, confidence: 1 },
      { a: "a", b: "d", cm: 50, confidence: 0.5 },
      { a: "b", b: "d", cm: 700, confidence: 0.2 },
      { a: "c", b: "d", cm: 1, confidence: 0 },
    ];
    allFinite(layout(ids, bad));
  });

  test("missing, negative and non-finite distances give finite positions", () => {
    const d: PairDistance[] = [
      { a: "a", b: "b", cm: 100, confidence: 1 },
      { a: "b", b: "c", cm: -5, confidence: 1 },
      { a: "a", b: "c", cm: Number.NaN, confidence: Number.NaN },
      { a: "a", b: "d", cm: Number.POSITIVE_INFINITY, confidence: 1 },
      { a: "x", b: "y", cm: 10, confidence: 1 },
    ];
    allFinite(layout(ids, d));
    allFinite(layout(ids, []));
  });

  test("low-Confidence outlier is down-weighted", () => {
    // 5 Peers so the good distances over-determine the scene.
    const ids5 = [...ids, "e"];
    const truth5 = [...truth, { x: 200, y: -200 }];
    const d = distancesOf(ids5, truth5).map((p) =>
      p.a === "a" && p.b === "d" ? { ...p, cm: p.cm + 150, confidence: 0.01 } : p,
    );
    const l = layout(ids5, d) as Position[];
    expect(rigidResidual(l, truth5)).toBeLessThan(10);
  });

  test("is deterministic and does not mutate its input", () => {
    const d = distancesOf(ids, truth);
    const copy = structuredClone(d);
    expect(layout(ids, d)).toEqual(layout(ids, d));
    expect(d).toEqual(copy);
  });
});
