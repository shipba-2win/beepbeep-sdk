import { describe, expect, test } from "bun:test";
import {
  type BeepBeepClient,
  BeepBeepError,
  createMockClient,
  NEAR_ULTRASONIC_CHIRP_SPEC,
  pairBiasKey,
  RoundAbortedError,
  RoundResult,
  SessionCode,
} from "./index";

const fast = { latencyMs: 0, slotMs: 1, seed: 42 } as const;

// The mock must be usable wherever the real client is.
const asClient = (c: BeepBeepClient) => c;

describe("createMockClient", () => {
  test("create gives a valid code, self and fake peers", async () => {
    const client = asClient(createMockClient({ ...fast, otherPeers: 2 }));
    const session = await client.create({ name: "Laptop", chirp: NEAR_ULTRASONIC_CHIRP_SPEC });
    expect(SessionCode.safeParse(session.code).success).toBe(true);
    expect(session.chirp).toEqual(NEAR_ULTRASONIC_CHIRP_SPEC);
    expect(session.self.name).toBe("Laptop");
    expect(session.peers).toHaveLength(3);
    expect(session.connection).toBe("connected");
  });

  test("unlockAudio makes self ready and emits peers", async () => {
    const client = createMockClient(fast);
    const session = await client.create({ name: "Laptop" });
    expect(session.self.status).toBe("connected");
    const seen: string[] = [];
    session.on("peers", (peers) => seen.push(peers[0]?.status ?? ""));
    await client.unlockAudio();
    expect(session.self.status).toBe("ready");
    expect(seen).toEqual(["ready"]);
  });

  test("measure resolves a schema-valid, accurate Distance Matrix and emits it", async () => {
    const client = createMockClient({ ...fast, otherPeers: 2, noiseCm: 0 });
    await client.unlockAudio();
    const session = await client.create({ name: "Laptop" });
    const phases: string[] = [];
    session.on("roundPhase", (p) => phases.push(p));
    const emitted = new Promise((r) => session.on("round", r));

    const result = await session.measure();

    expect(RoundResult.parse(result)).toEqual(result);
    expect(await emitted).toEqual(result);
    expect(phases).toEqual(["arming", "emitting", "collecting", "idle"]);
    expect(result.order).toHaveLength(3);
    expect(result.distances).toHaveLength(3);
    const pos = client.simulate.positions();
    for (const d of result.distances) {
      const a = pos[d.a];
      const b = pos[d.b];
      if (!a || !b) throw new Error("unknown peer");
      expect(Math.abs(d.cm - Math.hypot(a.x - b.x, a.y - b.y))).toBeLessThan(0.5);
    }
  });

  test("measure returns a Layout in the relative frame that matches the true geometry", async () => {
    const client = createMockClient({ ...fast, otherPeers: 3, noiseCm: 0 });
    await client.unlockAudio();
    const session = await client.create({ name: "Laptop" });
    const result = await session.measure();

    const layout = result.layout;
    if (!layout) throw new Error("expected a layout for 4 peers");
    expect(layout.map((p) => p.peerId)).toEqual(result.order);
    expect(layout[0]).toMatchObject({ x: 0, y: 0 });
    expect(layout[1]?.y).toBe(0);
    expect(layout[1]?.x).toBeGreaterThan(0);
    expect(layout[2]?.y).toBeGreaterThan(0);

    const truth = client.simulate.positions();
    for (let i = 0; i < layout.length; i++) {
      for (let j = i + 1; j < layout.length; j++) {
        const [p, q] = [layout[i], layout[j]];
        const [tp, tq] = [truth[p?.peerId ?? ""], truth[q?.peerId ?? ""]];
        if (!p || !q || !tp || !tq) throw new Error("unknown peer");
        const got = Math.hypot(p.x - q.x, p.y - q.y);
        expect(Math.abs(got - Math.hypot(tp.x - tq.x, tp.y - tq.y))).toBeLessThan(0.5);
      }
    }
  });

  test("layout is null with only 2 Peers", async () => {
    const client = createMockClient({ ...fast, otherPeers: 1 });
    await client.unlockAudio();
    const session = await client.create({ name: "Laptop" });
    expect((await session.measure()).layout).toBeNull();
  });

  test("movePeer changes the measured distance", async () => {
    const client = createMockClient({ ...fast, otherPeers: 1, noiseCm: 0 });
    await client.unlockAudio();
    const session = await client.create({ name: "Laptop" });
    const other = session.peers[1];
    if (!other) throw new Error("no other peer");
    client.simulate.movePeer(session.self.id, 0, 0);
    client.simulate.movePeer(other.id, 100, 0);
    const result = await session.measure();
    expect(result.distances[0]?.cm).toBeCloseTo(100, 0);
  });

  test("abortNextRound rejects measure and emits aborted", async () => {
    const client = createMockClient(fast);
    await client.unlockAudio();
    const session = await client.create({ name: "Laptop" });
    const aborted = new Promise((r) => session.on("aborted", r));
    client.simulate.abortNextRound("low-confidence", "p_x");
    const err = await session.measure().catch((e) => e);
    expect(err).toBeInstanceOf(RoundAbortedError);
    expect(err.reason).toBe("low-confidence");
    expect(await aborted).toMatchObject({ reason: "low-confidence", peerId: "p_x" });
    expect(session.roundPhase).toBe("idle");
    await expect(session.measure()).resolves.toBeTruthy();
  });

  test("dropConnection aborts a running Round with peer-dropped, then reconnects", async () => {
    const client = createMockClient({ ...fast, slotMs: 20 });
    await client.unlockAudio();
    const session = await client.create({ name: "Laptop" });
    const states: string[] = [];
    session.on("state", (s) => states.push(s));
    const pending = session.measure().catch((e) => e);
    client.simulate.dropConnection(5);
    expect((await pending).reason).toBe("peer-dropped");
    await Bun.sleep(10);
    expect(states).toEqual(["reconnecting", "connected"]);
  });

  test("errors: busy, not-enough-peers, forbidden for observers, unknown code", async () => {
    const client = createMockClient({ ...fast, slotMs: 10 });
    await client.unlockAudio();
    const session = await client.create({ name: "Laptop" });
    const first = session.measure();
    await expect(session.measure()).rejects.toMatchObject({ code: "busy" });
    await first;

    const lonely = await createMockClient({ ...fast, otherPeers: 0 }).create({ name: "A" });
    await expect(lonely.measure()).rejects.toMatchObject({ code: "not-enough-peers" });

    const observer = await createMockClient(fast).join("K7PX2M", { name: "Mon", role: "observer" });
    expect(observer.self.role).toBe("observer");
    await expect(observer.measure()).rejects.toMatchObject({ code: "forbidden" });

    const err = await createMockClient(fast)
      .join("nope", { name: "A" })
      .catch((e) => e);
    expect(err).toBeInstanceOf(BeepBeepError);
    expect(err.code).toBe("session-not-found");
  });

  test("calibrate solves the Self-offset that makes the known distance come out right", async () => {
    const client = createMockClient({ ...fast, otherPeers: 1, noiseCm: 0 });
    await client.unlockAudio();
    const session = await client.create({ name: "Laptop" });
    const other = session.peers[1];
    if (!other) throw new Error("no other peer");
    client.simulate.movePeer(session.self.id, 0, 0);
    client.simulate.movePeer(other.id, 90, 0);
    // Pretend the tape says 100 cm: the mock geometry is 90, so the offset must add 10 cm.
    const { selfOffsetCm } = await session.calibrate(other.id, 100);
    expect(selfOffsetCm).toBeCloseTo(20, 0);
    expect(session.self.selfOffsetCm).toBe(selfOffsetCm);
    const after = await session.measure();
    expect(after.distances[0]?.cm).toBeCloseTo(100, 0);
  });

  describe("subsets, partial results and pair bias", () => {
    const setup = async (otherPeers: number) => {
      const client = createMockClient({ ...fast, otherPeers, noiseCm: 0 });
      await client.unlockAudio();
      const session = await client.create({ name: "Laptop" });
      const ids = session.peers.map((p) => p.id);
      return { client, session, ids };
    };

    test("measure({ peers }) runs the Round over the subset only", async () => {
      const { session, ids } = await setup(2);
      const [a, b, c] = ids as [string, string, string];

      const result = await session.measure({ peers: [b, c] });

      expect(result.order).toEqual([b, c]);
      expect(result.distances).toHaveLength(1);
      expect(result.dropped).toBeUndefined();
      expect(a).toBe(session.self.id);
    });

    test("a bad subset is refused like the server does", async () => {
      const { session, ids } = await setup(2);
      const first = ids[0] as string;
      await expect(session.measure({ peers: [first] })).rejects.toMatchObject({
        code: "not-enough-peers",
      });
      await expect(session.measure({ peers: [first, "nobody"] })).rejects.toMatchObject({
        code: "peer-not-found",
      });
    });

    test("a deaf Peer drops its pairs instead of aborting, and the Round aborts if none is left", async () => {
      const { client, session, ids } = await setup(2);
      const [a, b, c] = ids as [string, string, string];
      client.simulate.setDeaf(c);

      const result = await session.measure();

      expect(result.distances.map((d) => [d.a, d.b])).toEqual([[a, b]]);
      expect(result.dropped).toEqual([
        { a, b: c, reason: "low-confidence" },
        { a: b, b: c, reason: "low-confidence" },
      ]);
      expect(result.layout).toBeNull();
      expect(RoundResult.safeParse(result).success).toBe(true);
      await expect(session.measure({ peers: [a, c] })).rejects.toBeInstanceOf(RoundAbortedError);
    });

    test("calibrate runs over the two devices only, so a deaf third Peer can't break it", async () => {
      const { client, session, ids } = await setup(2);
      const [, b, c] = ids as [string, string, string];
      client.simulate.setDeaf(c);
      client.simulate.movePeer(session.self.id, 0, 0);
      client.simulate.movePeer(b, 90, 0);

      const { selfOffsetCm } = await session.calibrate(b, 100);

      expect(selfOffsetCm).toBeCloseTo(20, 0);
    });

    test("pair-bias calibration learns a signed bias and corrects later results", async () => {
      const { client, session, ids } = await setup(1);
      const [a, b] = ids as [string, string];
      client.simulate.movePeer(a, 0, 0);
      client.simulate.movePeer(b, 106, 0);

      const { pairBiasCm } = await session.calibrate(b, 100, { mode: "pair-bias" });

      expect(pairBiasCm).toBeCloseTo(-6, 0);
      expect(session.pairBiasCm()).toEqual({ [pairBiasKey(a, b)]: pairBiasCm });
      expect(session.self.selfOffsetCm).toBe(0);
      expect((await session.measure()).distances[0]?.cm).toBeCloseTo(100, 0);
      const again = await session.calibrate(b, 100, { mode: "pair-bias" });
      expect(again.pairBiasCm).toBeCloseTo(pairBiasCm, 0);
    });

    test("the pairBiasCm option is applied from the start", async () => {
      const client = createMockClient({
        ...fast,
        otherPeers: 1,
        noiseCm: 0,
        pairBiasCm: { "x|y": 3 },
      });
      await client.unlockAudio();
      const session = await client.create({ name: "L" });
      expect(session.pairBiasCm()).toEqual({ "x|y": 3 });
    });
  });
});
