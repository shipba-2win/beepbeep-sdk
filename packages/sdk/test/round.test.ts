import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  BeepBeepError,
  type BeepBeepSession,
  createBeepBeepClient,
  type PeerRole,
  type RoundAborted,
  RoundAbortedError,
  type RoundResult,
} from "../src/index";
import { type FakeServer, startFakeServer } from "./fake-server";
import { waitFor } from "./helpers";
import { type SimulatedDevice, type SimulatedDeviceOptions, SimulatedRoom } from "./simulated-room";

const TOLERANCE_CM = 2;

describe("a Round end to end against the fake server", () => {
  let fake: FakeServer;
  let room: SimulatedRoom;
  const sessions: BeepBeepSession[] = [];

  beforeEach(() => {
    fake = startFakeServer({ slotMs: 120 });
    room = new SimulatedRoom();
  });

  afterEach(async () => {
    await Promise.all(sessions.splice(0).map((s) => s.leave()));
    await fake.stop();
  });

  /** A device in the room that joins (or creates) the Session through the public API. */
  const join = async (
    name: string,
    options: SimulatedDeviceOptions,
    code?: string,
    role: PeerRole = "peer",
  ): Promise<{ session: BeepBeepSession; device: SimulatedDevice }> => {
    const device = room.device(options);
    const client = createBeepBeepClient(
      { serverUrl: fake.url, selfOffsetCm: device.selfOffsetCm },
      { audio: device },
    );
    if (role === "peer") await client.unlockAudio();
    const session = code ? await client.join(code, { name, role }) : await client.create({ name });
    sessions.push(session);
    if (role === "peer") await waitFor(() => session.self.status === "ready", `${name} ready`);
    return { session, device };
  };

  const distanceCm = (p: { x: number; y: number }, q: { x: number; y: number }) =>
    Math.hypot(p.x - q.x, p.y - q.y);
  const pair = (result: RoundResult, a: string, b: string) =>
    result.distances.find((d) => (d.a === a && d.b === b) || (d.a === b && d.b === a));

  test("2 Peers get their distance within 2 cm", async () => {
    const a = await join("A", { position: { x: 0, y: 0 }, selfOffsetCm: 8 });
    const b = await join(
      "B",
      { position: { x: 150, y: 0 }, sampleRate: 44_100, selfOffsetCm: 12 },
      a.session.code,
    );

    const result = await a.session.measure();

    expect(result.order).toEqual([a.session.self.id, b.session.self.id]);
    expect(result.distances).toHaveLength(1);
    expect(result.distances[0]?.cm).toBeCloseTo(150, -1);
    expect(Math.abs((result.distances[0]?.cm ?? 0) - 150)).toBeLessThan(TOLERANCE_CM);
    expect(result.layout).toBeNull();
  });

  test("3 Peers get all Pair Distances and a Layout from one Round", async () => {
    const spots = [
      { x: 0, y: 0 },
      { x: 200, y: 0 },
      { x: 80, y: 140 },
    ];
    const a = await join("A", { position: spots[0] as never, sampleRate: 48_000 });
    const b = await join("B", { position: spots[1] as never, sampleRate: 44_100 }, a.session.code);
    const c = await join("C", { position: spots[2] as never, sampleRate: 48_000 }, a.session.code);
    const ids = [a, b, c].map((m) => m.session.self.id);

    const result = await b.session.measure();

    expect(result.distances).toHaveLength(3);
    for (let i = 0; i < 3; i++) {
      for (let j = i + 1; j < 3; j++) {
        const found = pair(result, ids[i] as string, ids[j] as string);
        const truth = distanceCm(spots[i] as never, spots[j] as never);
        expect(Math.abs((found?.cm ?? Number.NaN) - truth)).toBeLessThan(TOLERANCE_CM);
      }
    }
    const positions = result.layout;
    expect(positions).toHaveLength(3);
    for (let i = 0; i < 3; i++) {
      for (let j = i + 1; j < 3; j++) {
        const p = positions?.find((x) => x.peerId === ids[i]) as { x: number; y: number };
        const q = positions?.find((x) => x.peerId === ids[j]) as { x: number; y: number };
        const truth = distanceCm(spots[i] as never, spots[j] as never);
        expect(Math.abs(distanceCm(p, q) - truth)).toBeLessThan(TOLERANCE_CM * 2);
      }
    }
  });

  test("every Peer and Observer gets the same `round` event the caller's measure() resolves with", async () => {
    const a = await join("A", { position: { x: 0, y: 0 } });
    const b = await join("B", { position: { x: 100, y: 0 } }, a.session.code);
    const watcher = await join("W", { position: { x: 0, y: 0 } }, a.session.code, "observer");
    const heard = new Map<string, RoundResult[]>();
    for (const [name, { session }] of [
      ["A", a],
      ["B", b],
      ["W", watcher],
    ] as const) {
      heard.set(name, []);
      session.on("round", (r) => heard.get(name)?.push(r));
    }

    const result = await b.session.measure();

    await waitFor(() => [...heard.values()].every((h) => h.length === 1), "all members told");
    for (const events of heard.values()) expect(events[0]).toEqual(result);
    expect(heard.get("B")?.[0]).toEqual(result);
  });

  test("an aborted Round rejects measure(), tells every member, and the next Round succeeds", async () => {
    const a = await join("A", { position: { x: 0, y: 0 } });
    const b = await join("B", { position: { x: 120, y: 0 } }, a.session.code);
    const c = await join("C", { position: { x: 60, y: 90 } }, a.session.code);
    const watcher = await join("W", { position: { x: 0, y: 0 } }, a.session.code, "observer");
    const told = new Map<string, RoundAborted[]>();
    for (const [name, { session }] of [
      ["A", a],
      ["B", b],
      ["C", c],
      ["W", watcher],
    ] as const) {
      told.set(name, []);
      session.on("aborted", (e) => told.get(name)?.push(e));
    }

    // Nobody hears B's or C's Chirp, so every pair misses a Detection and none is left.
    b.device.muted = true;
    c.device.muted = true;
    const error = await a.session.measure().then(
      () => null,
      (e: unknown) => e,
    );

    expect(error).toBeInstanceOf(RoundAbortedError);
    expect(error).toMatchObject({ reason: "low-confidence" });
    await waitFor(() => [...told.values()].every((t) => t.length === 1), "all members told");
    for (const events of told.values()) expect(events[0]?.reason).toBe("low-confidence");
    await waitFor(() => a.session.roundPhase === "idle", "Round cleared");

    b.device.muted = false;
    c.device.muted = false;
    const result = await a.session.measure();
    expect(result.distances).toHaveLength(3);
  });

  test("measure() rejects with busy while a Round is running", async () => {
    const a = await join("A", { position: { x: 0, y: 0 } });
    const b = await join("B", { position: { x: 100, y: 0 } }, a.session.code);
    const first = a.session.measure();
    await waitFor(() => b.session.roundPhase !== "idle", "Round running");

    const error = await b.session.measure().then(
      () => null,
      (e: unknown) => e,
    );

    expect(error).toBeInstanceOf(BeepBeepError);
    expect(error).toMatchObject({ code: "busy" });
    await first;
  });

  test("measure() rejects with not-enough-peers with fewer than 2 ready Peers", async () => {
    const a = await join("A", { position: { x: 0, y: 0 } });

    const error = await a.session.measure().then(
      () => null,
      (e: unknown) => e,
    );

    expect(error).toBeInstanceOf(BeepBeepError);
    expect(error).not.toBeInstanceOf(RoundAbortedError);
    expect(error).toMatchObject({ code: "not-enough-peers" });
  });

  describe("a recording that dropped samples", () => {
    test("between the Chirps aborts the Round as low-confidence for that Peer and emits an error", async () => {
      const a = await join("A", { position: { x: 0, y: 0 } });
      const b = await join(
        "B",
        { position: { x: 120, y: 0 }, dropSamples: () => ({ samples: 64, where: "between" }) },
        a.session.code,
      );
      const errors: BeepBeepError[] = [];
      a.session.on("error", (e) => errors.push(e));
      b.session.on("error", (e) => errors.push(e));
      const aborted: RoundAborted[] = [];
      a.session.on("aborted", (e) => aborted.push(e));

      const error = await a.session.measure().then(
        () => null,
        (e: unknown) => e,
      );

      expect(error).toBeInstanceOf(RoundAbortedError);
      expect(error).toMatchObject({ reason: "low-confidence" });
      await waitFor(() => aborted.length === 1, "abort announced");
      expect(JSON.stringify(aborted[0])).toContain(b.session.self.id);
      expect(aborted[0]?.reason).toBe("low-confidence");
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatchObject({ code: "internal" });
      expect(errors[0]?.message).toContain("64 samples missing");
      expect(errors[0]?.message).toMatch(/at sample \d+/);
    });

    test("outside the span of the Chirps is ignored", async () => {
      const a = await join("A", { position: { x: 0, y: 0 } });
      const b = await join(
        "B",
        { position: { x: 120, y: 0 }, dropSamples: () => ({ samples: 64, where: "after" }) },
        a.session.code,
      );
      const errors: BeepBeepError[] = [];
      b.session.on("error", (e) => errors.push(e));

      const result = await a.session.measure();

      expect(result.distances).toHaveLength(1);
      expect(Math.abs((result.distances[0]?.cm ?? 0) - 120)).toBeLessThan(TOLERANCE_CM);
      expect(errors).toEqual([]);
    });
  });
});
