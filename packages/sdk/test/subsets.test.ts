import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  type BeepBeepSession,
  createBeepBeepClient,
  pairBiasKey,
  type RoundResult,
} from "../src/index";
import { type FakeServer, startFakeServer } from "./fake-server";
import { waitFor } from "./helpers";
import { type SimulatedDevice, type SimulatedDeviceOptions, SimulatedRoom } from "./simulated-room";

const TOLERANCE_CM = 2;

describe("Rounds over a subset of Peers and partial results", () => {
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

  const join = async (
    name: string,
    options: SimulatedDeviceOptions,
    code?: string,
    clientOffsetCm = options.selfOffsetCm ?? 0,
  ): Promise<{ session: BeepBeepSession; device: SimulatedDevice }> => {
    const device = room.device(options);
    const client = createBeepBeepClient(
      { serverUrl: fake.url, selfOffsetCm: clientOffsetCm },
      { audio: device },
    );
    await client.unlockAudio();
    const session = code ? await client.join(code, { name }) : await client.create({ name });
    sessions.push(session);
    await waitFor(() => session.self.status === "ready", `${name} ready`);
    return { session, device };
  };

  /** Three devices; `C` is deaf to every other device (a laptop that can't hear near-ultrasound). */
  const threeWithDeafC = async () => {
    const a = await join("A", { position: { x: 0, y: 0 } });
    const b = await join("B", { position: { x: 150, y: 0 }, sampleRate: 44_100 }, a.session.code);
    const c = await join("C", { position: { x: 80, y: 140 }, deaf: true }, a.session.code);
    return { a, b, c, idA: a.session.self.id, idB: b.session.self.id, idC: c.session.self.id };
  };

  const pair = (result: RoundResult, a: string, b: string) =>
    result.distances.find((d) => (d.a === a && d.b === b) || (d.a === b && d.b === a));
  const sameKey = (x: { a: string; b: string }, a: string, b: string) =>
    pairBiasKey(x.a, x.b) === pairBiasKey(a, b);

  test("a Round where one device hears nobody returns the other pair and lists the dropped ones", async () => {
    const { a, b, idA, idB, idC } = await threeWithDeafC();
    const atB: RoundResult[] = [];
    b.session.on("round", (r) => atB.push(r));

    const result = await a.session.measure();

    expect(result.order).toEqual([idA, idB, idC]);
    expect(result.distances).toHaveLength(1);
    expect(Math.abs((pair(result, idA, idB)?.cm ?? 0) - 150)).toBeLessThan(TOLERANCE_CM);
    expect(result.dropped).toHaveLength(2);
    expect(result.dropped?.every((d) => d.reason === "low-confidence")).toBe(true);
    expect(result.dropped?.some((d) => sameKey(d, idA, idC))).toBe(true);
    expect(result.dropped?.some((d) => sameKey(d, idB, idC))).toBe(true);
    expect(result.layout).toBeNull(); // only 2 Peers are connected by the remaining pair
    await waitFor(() => atB.length === 1, "B told");
    expect(atB[0]?.dropped).toEqual(result.dropped);
  });

  test("a device that can't hear one other device drops only that pair and keeps a Layout", async () => {
    const a = await join("A", { position: { x: 0, y: 0 } });
    const b = await join("B", { position: { x: 200, y: 0 } }, a.session.code);
    const c = await join("C", { position: { x: 80, y: 140 } }, a.session.code);
    c.device.deafTo.add(a.device);
    const [idA, idB, idC] = [a, b, c].map((d) => d.session.self.id) as [string, string, string];

    const result = await a.session.measure();

    expect(result.dropped).toEqual([expect.objectContaining({ reason: "low-confidence" })]);
    expect(sameKey(result.dropped?.[0] as { a: string; b: string }, idA, idC)).toBe(true);
    expect(result.distances).toHaveLength(2);
    expect(Math.abs((pair(result, idA, idB)?.cm ?? 0) - 200)).toBeLessThan(TOLERANCE_CM);
    expect(Math.abs((pair(result, idB, idC)?.cm ?? 0) - Math.hypot(120, 140))).toBeLessThan(
      TOLERANCE_CM,
    );
    expect(result.layout?.map((p) => p.peerId)).toEqual([idA, idB, idC]);
  });

  test("a full Round has no `dropped`", async () => {
    const a = await join("A", { position: { x: 0, y: 0 } });
    await join("B", { position: { x: 120, y: 0 } }, a.session.code);

    const result = await a.session.measure();

    expect(result.dropped).toBeUndefined();
  });

  test("repeats combine partial Rounds and keep the pairs no Round measured in `dropped`", async () => {
    const { a, idA, idB, idC } = await threeWithDeafC();

    const result = await a.session.measure({ repeats: 2 });

    expect(result.rounds).toHaveLength(2);
    expect(result.distances).toHaveLength(1);
    expect(Math.abs((pair(result, idA, idB)?.cm ?? 0) - 150)).toBeLessThan(TOLERANCE_CM);
    expect(result.pairs).toHaveLength(1);
    expect(result.dropped).toHaveLength(2);
    expect(result.dropped?.some((d) => sameKey(d, idA, idC))).toBe(true);
  });

  test("measure({ peers: [a, b] }) succeeds with a third device that is deaf to everyone", async () => {
    const { a, b, c, idA, idB } = await threeWithDeafC();

    const result = await a.session.measure({ peers: [idA, idB] });

    expect(fake.received.filter((m) => m.type === "round.request").at(-1)).toEqual({
      type: "round.request",
      peers: [idA, idB],
    });
    expect(result.order).toEqual([idA, idB]);
    expect(result.dropped).toBeUndefined();
    expect(Math.abs((pair(result, idA, idB)?.cm ?? 0) - 150)).toBeLessThan(TOLERANCE_CM);
    // C took no part: the Round it sat out ran on without it, so it ends in `idle` for C too.
    await waitFor(() => c.session.roundPhase === "idle", "Round over");
    expect(b.session.roundPhase).toBe("idle");
  });

  test("a device outside the subset can request the Round, and repeats keep the subset", async () => {
    const { a, c, idA, idB } = await threeWithDeafC();

    const result = await c.session.measure({ peers: [idA, idB], repeats: 2 });

    expect(result.rounds.map((r) => r.order)).toEqual([
      [idA, idB],
      [idA, idB],
    ]);
    expect(Math.abs((pair(result, idA, idB)?.cm ?? 0) - 150)).toBeLessThan(TOLERANCE_CM);
    expect(
      fake.received.filter((m) => m.type === "round.request" && m.peers?.length === 2),
    ).toHaveLength(2);
    await waitFor(() => a.session.roundPhase === "idle", "Round over");
  });

  test("a bad subset is refused with not-enough-peers or peer-not-found", async () => {
    const { a, idA, idB } = await threeWithDeafC();
    const code = (p: Promise<unknown>) =>
      p.then(
        () => null,
        (e: unknown) => (e as { code?: string }).code,
      );

    expect(await code(a.session.measure({ peers: [idA] }))).toBe("not-enough-peers");
    expect(await code(a.session.measure({ peers: [idA, idA] }))).toBe("not-enough-peers");
    expect(await code(a.session.measure({ peers: [idA, "nobody"] }))).toBe("peer-not-found");
    expect(await code(a.session.measure({ peers: [idA, idB] }))).toBeNull();
  });

  test("calibrating between two phones works with a deaf third device in the Session", async () => {
    // A's speaker-to-mic distance is 8 cm and the client doesn't know it.
    const a = await join("A", { position: { x: 0, y: 0 }, selfOffsetCm: 8 }, undefined, 0);
    const b = await join("B", { position: { x: 150, y: 0 } }, a.session.code);
    await join("C", { position: { x: 80, y: 140 }, deaf: true }, a.session.code);

    const { selfOffsetCm } = await a.session.calibrate(b.session.self.id, 150);

    expect(Math.abs(selfOffsetCm - 8)).toBeLessThan(TOLERANCE_CM * 2);
    expect(fake.received.filter((m) => m.type === "round.request").at(-1)).toEqual({
      type: "round.request",
      peers: [a.session.self.id, b.session.self.id],
    });
  });
});

describe("pair bias calibration", () => {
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

  const join = async (
    name: string,
    options: SimulatedDeviceOptions,
    {
      code,
      clientOffsetCm = options.selfOffsetCm ?? 0,
      pairBiasCm,
    }: { code?: string; clientOffsetCm?: number; pairBiasCm?: Record<string, number> } = {},
  ) => {
    const client = createBeepBeepClient(
      {
        serverUrl: fake.url,
        selfOffsetCm: clientOffsetCm,
        ...(pairBiasCm ? { pairBiasCm } : {}),
      },
      { audio: room.device(options) },
    );
    await client.unlockAudio();
    const session = code ? await client.join(code, { name }) : await client.create({ name });
    sessions.push(session);
    await waitFor(() => session.self.status === "ready", `${name} ready`);
    return session;
  };

  const cm = (result: RoundResult, a: string, b: string) =>
    result.distances.find((d) => pairBiasKey(d.a, d.b) === pairBiasKey(a, b))?.cm ?? Number.NaN;

  // The pair measures 143 cm for a true 150: A's real speaker-to-mic distance is 14 cm and the
  // client was told 0, which shortens the distance by half of it (7 cm).
  test("recovers a known +7 cm bias within 1 cm, and later measurements are corrected", async () => {
    const a = await join(
      "A",
      { position: { x: 0, y: 0 }, selfOffsetCm: 14 },
      { clientOffsetCm: 0 },
    );
    const b = await join("B", { position: { x: 150, y: 0 } }, { code: a.code });
    const key = pairBiasKey(a.self.id, b.self.id);
    const before = await a.measure();
    expect(cm(before, a.self.id, b.self.id)).toBeLessThan(146);

    const { pairBiasCm } = await a.calibrate(b.self.id, 150, { mode: "pair-bias", repeats: 3 });

    expect(Math.abs(pairBiasCm - 7)).toBeLessThan(1);
    expect(a.pairBiasCm()).toEqual({ [key]: pairBiasCm });
    expect(a.self.selfOffsetCm).toBe(0); // no Self-offset was announced
    const events: RoundResult[] = [];
    a.on("round", (r) => events.push(r));
    const after = await a.measure();
    expect(Math.abs(cm(after, a.self.id, b.self.id) - 150)).toBeLessThan(TOLERANCE_CM);
    expect(Math.abs(cm(events[0] as RoundResult, a.self.id, b.self.id) - 150)).toBeLessThan(
      TOLERANCE_CM,
    );
    const repeated = await a.measure({ repeats: 2 });
    expect(Math.abs(cm(repeated, a.self.id, b.self.id) - 150)).toBeLessThan(TOLERANCE_CM);
  });

  // The pair measures 156 cm for a true 150: the client was told A's speaker-to-mic distance is
  // 12 cm but the device has none, which lengthens the distance by 6 cm. A Self-offset can't
  // express a correction of -6 cm.
  test("recovers a known -6 cm bias within 1 cm, and later measurements are corrected", async () => {
    const a = await join("A", { position: { x: 0, y: 0 } }, { clientOffsetCm: 12 });
    const b = await join("B", { position: { x: 150, y: 0 } }, { code: a.code });

    const { pairBiasCm } = await a.calibrate(b.self.id, 150, { mode: "pair-bias", repeats: 3 });

    expect(Math.abs(pairBiasCm + 6)).toBeLessThan(1);
    const after = await a.measure();
    expect(Math.abs(cm(after, a.self.id, b.self.id) - 150)).toBeLessThan(TOLERANCE_CM);
  });

  test("calibrating again doesn't stack the bias, and the bias is client-side only", async () => {
    const a = await join(
      "A",
      { position: { x: 0, y: 0 }, selfOffsetCm: 14 },
      { clientOffsetCm: 0 },
    );
    const b = await join("B", { position: { x: 150, y: 0 } }, { code: a.code });
    const first = await a.calibrate(b.self.id, 150, { mode: "pair-bias", repeats: 3 });

    const second = await a.calibrate(b.self.id, 150, { mode: "pair-bias", repeats: 3 });

    expect(Math.abs(second.pairBiasCm - first.pairBiasCm)).toBeLessThan(1);
    const seenByB = await b.measure();
    expect(cm(seenByB, a.self.id, b.self.id)).toBeLessThan(146); // B has no table: uncorrected
  });

  test("a pairBiasCm client option is applied without calibrating", async () => {
    const a = await join("A", { position: { x: 0, y: 0 } });
    const key = pairBiasKey("x", "y");
    expect(key).toBe("x|y");
    expect(pairBiasKey("y", "x")).toBe("x|y");
    const b = await join("B", { position: { x: 150, y: 0 } }, { code: a.code });
    const biased = await join(
      "C",
      { position: { x: 0, y: 150 } },
      { code: a.code, pairBiasCm: { [pairBiasKey(a.self.id, b.self.id)]: -5 } },
    );

    const result = await biased.measure({ peers: [a.self.id, b.self.id] });

    expect(Math.abs(cm(result, a.self.id, b.self.id) - 145)).toBeLessThan(TOLERANCE_CM);
    expect(biased.pairBiasCm()).toEqual({ [pairBiasKey(a.self.id, b.self.id)]: -5 });
  });

  test("calibrates a pair with a deaf third device in the Session", async () => {
    const a = await join(
      "A",
      { position: { x: 0, y: 0 }, selfOffsetCm: 14 },
      { clientOffsetCm: 0 },
    );
    const b = await join("B", { position: { x: 150, y: 0 } }, { code: a.code });
    await join("C", { position: { x: 80, y: 140 }, deaf: true }, { code: a.code });

    const { pairBiasCm } = await a.calibrate(b.self.id, 150, { mode: "pair-bias", repeats: 3 });

    expect(Math.abs(pairBiasCm - 7)).toBeLessThan(1);
  });
});
