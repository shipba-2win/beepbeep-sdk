import { describe, expect, test } from "bun:test";
import { createDistanceTracker, type DistanceTrackerOptions, type PairTrack } from "./index";

const A = "p_a";
const B = "p_b";

/** Small deterministic PRNG so the runs are repeatable. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function setup(options: DistanceTrackerOptions = {}) {
  const clock = { t: 1_000 };
  const tracker = createDistanceTracker({ ...options, now: () => clock.t });
  const feed = (cm: number, dtMs = 500) => {
    clock.t += dtMs;
    const [track] = tracker.update({ distances: [{ a: A, b: B, cm, confidence: 1 }] });
    return track as PairTrack;
  };
  return { clock, tracker, feed };
}

describe("createDistanceTracker", () => {
  test("static pair with ±2 cm noise and 10% +40 cm outliers converges within 1 cm; outliers never move it more than 1 cm", () => {
    for (const seed of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]) {
      const random = rng(seed);
      const { feed } = setup();
      const truth = 150;
      let prev: number | undefined;
      let outliers = 0;
      let run = 0;
      for (let i = 0; i < 100; i++) {
        // 3 identical outliers in a row are indistinguishable from a real move of the pair
        // (see followRounds), so the random outliers never form a run that long.
        const outlier = i > 0 && run < 2 && random() < 0.1;
        run = outlier ? run + 1 : 0;
        const raw = truth + (random() * 4 - 2) + (outlier ? 40 : 0);
        const track = feed(raw);
        if (outlier && prev !== undefined) {
          outliers++;
          expect(Math.abs(track.smoothedCm - prev)).toBeLessThanOrEqual(1);
        }
        if (i >= 20) expect(Math.abs(track.smoothedCm - truth)).toBeLessThan(1);
        prev = track.smoothedCm;
      }
      expect(outliers).toBeGreaterThan(0);
    }
  });

  test("a rejected outlier leaves the smoothed value untouched", () => {
    const { feed } = setup();
    for (let i = 0; i < 10; i++) feed(100 + (i % 2));
    const before = feed(100).smoothedCm;
    const track = feed(140);
    expect(track.smoothedCm).toBe(before);
    expect(track.lastRawCm).toBe(140);
    expect(track.rejected).toBe(1);
  });

  test("a pair that moves 50 cm is followed within 3 Rounds by default", () => {
    const random = rng(7);
    const { feed } = setup();
    for (let i = 0; i < 20; i++) feed(100 + (random() * 4 - 2));
    let rounds = 0;
    let track = feed(150 + (random() * 4 - 2));
    rounds++;
    while (Math.abs(track.smoothedCm - 150) > 2 && rounds < 10) {
      track = feed(150 + (random() * 4 - 2));
      rounds++;
    }
    expect(rounds).toBeLessThanOrEqual(3);
  });

  test("the number of Rounds to follow a move is configurable", () => {
    const { feed } = setup({ followRounds: 2 });
    for (let i = 0; i < 10; i++) feed(100);
    feed(150);
    expect(Math.abs(feed(150).smoothedCm - 150)).toBeLessThan(1);
  });

  test("a lone outlier does not start a move, and two disagreeing outliers don't either", () => {
    const { feed } = setup();
    for (let i = 0; i < 10; i++) feed(100);
    feed(140);
    feed(200);
    expect(feed(140).smoothedCm).toBeCloseTo(100, 5);
  });

  test("follows a steadily moving pair without lagging far", () => {
    const { feed } = setup({ processNoiseCm: 3 });
    let track = feed(100);
    for (let i = 1; i <= 30; i++) track = feed(100 + i * 2);
    expect(Math.abs(track.smoothedCm - 160)).toBeLessThan(4);
  });

  test("a pair with no accepted sample goes stale and is reported", () => {
    const { clock, tracker, feed } = setup({ staleAfterMs: 2_000 });
    const stale: PairTrack[] = [];
    tracker.on("stale", (t) => stale.push(t));
    const last = feed(120);
    expect(last.stale).toBe(false);
    clock.t += 1_500;
    expect(tracker.get(A, B)?.stale).toBe(false);
    clock.t += 1_000;
    const t = tracker.get(A, B);
    expect(t?.stale).toBe(true);
    expect(t?.ageMs).toBe(2_500);
    expect(t?.smoothedCm).toBeCloseTo(120, 5);
    expect(tracker.pairs()[0]?.stale).toBe(true);
    expect(tracker.sweep()).toHaveLength(1);
    expect(tracker.sweep()).toHaveLength(0);
    expect(stale).toHaveLength(1);
  });

  test("rejected values do not keep a pair fresh", () => {
    const { clock, tracker, feed } = setup({ staleAfterMs: 800 });
    for (let i = 0; i < 5; i++) feed(100);
    feed(160, 500);
    expect(tracker.get(A, B)?.stale).toBe(false);
    clock.t += 400;
    expect(tracker.get(A, B)?.stale).toBe(true);
  });

  test("a stale pair restarts from its next value instead of gating against old data", () => {
    const { feed } = setup({ staleAfterMs: 1_000 });
    for (let i = 0; i < 5; i++) feed(100);
    const track = feed(300, 5_000);
    expect(track.smoothedCm).toBe(300);
    expect(track.samples).toBe(1);
    expect(track.stale).toBe(false);
  });

  test("exposes spread, samples and age, and tracks pairs independently of peer order", () => {
    const { clock, tracker, feed } = setup();
    for (const cm of [97, 100, 103, 99, 101]) feed(cm);
    clock.t += 300;
    tracker.update({ distances: [{ a: B, b: A, cm: 100, confidence: 1 }] });
    clock.t += 250;
    const t = tracker.get(B, A) as PairTrack;
    expect(t.samples).toBe(6);
    expect(t.spreadCm).toBeGreaterThan(0);
    expect(t.ageMs).toBe(250);
    expect(tracker.pairs()).toHaveLength(1);
  });

  test("emits change only when the smoothed value changes, and reset forgets pairs", () => {
    const { tracker, feed } = setup();
    const changes: number[] = [];
    const off = tracker.on("change", (t) => changes.push(t.smoothedCm));
    feed(100);
    feed(100);
    feed(140); // rejected: no change
    expect(changes).toHaveLength(1);
    feed(104);
    expect(changes).toHaveLength(2);
    off();
    feed(100);
    expect(changes).toHaveLength(2);
    tracker.reset(A, B);
    expect(tracker.get(A, B)).toBeUndefined();
  });

  test("ignores non-finite distances", () => {
    const { feed, tracker } = setup();
    feed(100);
    tracker.update({ distances: [{ a: A, b: B, cm: Number.NaN, confidence: 1 }] });
    expect(tracker.get(A, B)?.smoothedCm).toBe(100);
  });

  test("ignores a distance that breaks a triangle (real case: 319.6 next to 73.5 and 68.4)", () => {
    const C = "p_c";
    const tracker = createDistanceTracker({ now: () => 0 });
    const round = (ab: number) => ({
      distances: [
        { a: A, b: B, cm: ab, confidence: 0.9 },
        { a: A, b: C, cm: 73.5, confidence: 0.9 },
        { a: B, b: C, cm: 68.4, confidence: 0.9 },
      ],
    });
    tracker.update(round(110));
    const tracks = tracker.update(round(319.6));
    expect(tracks.map((t) => t.b)).toEqual([C, C]);
    expect(tracker.get(A, B)?.lastRawCm).toBe(110);
    expect(tracker.get(A, B)?.rejected).toBe(0);
    const off = createDistanceTracker({ now: () => 0, consistency: false });
    off.update(round(319.6));
    expect(off.get(A, B)?.lastRawCm).toBe(319.6);
  });
});
