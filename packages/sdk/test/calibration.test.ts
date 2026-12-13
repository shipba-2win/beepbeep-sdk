import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  BeepBeepError,
  type BeepBeepSession,
  CalibrationError,
  createBeepBeepClient,
  type PeerRole,
  type RoundResult,
} from "../src/index";
import { type FakeServer, startFakeServer } from "./fake-server";
import { waitFor } from "./helpers";
import { type SimulatedDevice, type SimulatedDeviceOptions, SimulatedRoom } from "./simulated-room";

const TOLERANCE_CM = 2;

describe("calibration of the Self-offset", () => {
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

  /**
   * A device joins through the public API. `configOffsetCm` is what the client is told (default
   * 0: the device doesn't know its own offset); the device's real offset is in `options`.
   */
  const join = async (
    name: string,
    options: SimulatedDeviceOptions,
    {
      code,
      configOffsetCm,
      role = "peer",
    }: { code?: string; configOffsetCm?: number; role?: PeerRole } = {},
  ): Promise<{ session: BeepBeepSession; device: SimulatedDevice }> => {
    const device = room.device(options);
    const client = createBeepBeepClient(
      {
        serverUrl: fake.url,
        ...(configOffsetCm === undefined ? {} : { selfOffsetCm: configOffsetCm }),
      },
      { audio: device },
    );
    if (role === "peer") await client.unlockAudio();
    const session = code ? await client.join(code, { name, role }) : await client.create({ name });
    sessions.push(session);
    if (role === "peer") await waitFor(() => session.self.status === "ready", `${name} ready`);
    return { session, device };
  };

  const pair = (result: RoundResult, a: string, b: string) =>
    result.distances.find((d) => (d.a === a && d.b === b) || (d.a === b && d.b === a))?.cm ??
    Number.NaN;

  test("a Peer with a 20 cm speaker-mic offset is off before calibration and within 2 cm after", async () => {
    const a = await join("A", { position: { x: 0, y: 0 }, selfOffsetCm: 20 });
    const b = await join(
      "B",
      { position: { x: 150, y: 0 }, sampleRate: 44_100 },
      { code: a.session.code },
    );

    const before = await a.session.measure();
    expect(Math.abs(pair(before, a.session.self.id, b.session.self.id) - 150)).toBeGreaterThan(5);

    const { selfOffsetCm } = await a.session.calibrate(b.session.self.id, 150);

    expect(selfOffsetCm).toBeCloseTo(20, -1);
    expect(Math.abs(selfOffsetCm - 20)).toBeLessThan(TOLERANCE_CM * 2);
    await waitFor(() => a.session.self.selfOffsetCm === selfOffsetCm, "offset announced");
    const after = await a.session.measure();
    expect(Math.abs(pair(after, a.session.self.id, b.session.self.id) - 150)).toBeLessThan(
      TOLERANCE_CM,
    );
  });

  test("a calibrated Self-offset corrects distances to every other Peer, at any distance", async () => {
    const a = await join("A", { position: { x: 0, y: 0 }, selfOffsetCm: 20 });
    const b = await join("B", { position: { x: 100, y: 0 } }, { code: a.session.code });
    const c = await join("C", { position: { x: 60, y: 180 } }, { code: a.session.code });
    const idA = a.session.self.id;

    await a.session.calibrate(b.session.self.id, 100);

    const result = await c.session.measure();
    expect(Math.abs(pair(result, idA, c.session.self.id) - Math.hypot(60, 180))).toBeLessThan(
      TOLERANCE_CM,
    );
    expect(Math.abs(pair(result, idA, b.session.self.id) - 100)).toBeLessThan(TOLERANCE_CM);
  });

  test("calibration accounts for the other Peer's own Self-offset", async () => {
    const a = await join("A", { position: { x: 0, y: 0 }, selfOffsetCm: 20 });
    const b = await join(
      "B",
      { position: { x: 120, y: 0 }, selfOffsetCm: 10 },
      { code: a.session.code, configOffsetCm: 10 },
    );

    const { selfOffsetCm } = await a.session.calibrate(b.session.self.id, 120);

    expect(Math.abs(selfOffsetCm - 20)).toBeLessThan(TOLERANCE_CM * 2);
    const result = await b.session.measure();
    expect(Math.abs(pair(result, a.session.self.id, b.session.self.id) - 120)).toBeLessThan(
      TOLERANCE_CM,
    );
  });

  test("calibrate() re-announces the solved Self-offset with peer.ready", async () => {
    const a = await join("A", { position: { x: 0, y: 0 }, selfOffsetCm: 20 });
    const b = await join("B", { position: { x: 100, y: 0 } }, { code: a.session.code });
    const readyCount = () => fake.received.filter((m) => m.type === "peer.ready").length;
    const before = readyCount();

    const { selfOffsetCm } = await a.session.calibrate(b.session.self.id, 100);

    await waitFor(() => readyCount() > before, "peer.ready re-sent");
    const last = fake.received.filter((m) => m.type === "peer.ready").at(-1);
    expect(last).toMatchObject({ type: "peer.ready", sampleRate: 48_000, selfOffsetCm });
  });

  test("a Self-offset set in the client config is announced and applied without calibrating", async () => {
    const a = await join(
      "A",
      { position: { x: 0, y: 0 }, selfOffsetCm: 20 },
      { configOffsetCm: 20 },
    );
    const b = await join("B", { position: { x: 150, y: 0 } }, { code: a.session.code });

    expect(a.session.self.selfOffsetCm).toBe(20);
    expect(b.session.self.selfOffsetCm).toBe(0);
    const result = await a.session.measure();
    expect(Math.abs(pair(result, a.session.self.id, b.session.self.id) - 150)).toBeLessThan(
      TOLERANCE_CM,
    );
  });

  test("calibrate() rejects for an unknown Peer, for itself and for a bad distance", async () => {
    const a = await join("A", { position: { x: 0, y: 0 } });
    const b = await join("B", { position: { x: 100, y: 0 } }, { code: a.session.code });
    const rejection = (p: Promise<unknown>) =>
      p.then(
        () => null,
        (e: unknown) => e,
      );

    expect(await rejection(a.session.calibrate("nobody", 100))).toMatchObject({
      code: "peer-not-found",
    });
    expect(await rejection(a.session.calibrate(a.session.self.id, 100))).toBeInstanceOf(
      BeepBeepError,
    );
    expect(await rejection(a.session.calibrate(b.session.self.id, 0))).toMatchObject({
      code: "invalid-message",
    });
  });

  test("an Observer can't calibrate", async () => {
    const a = await join("A", { position: { x: 0, y: 0 } });
    const b = await join("B", { position: { x: 100, y: 0 } }, { code: a.session.code });
    const watcher = await join(
      "W",
      { position: { x: 0, y: 0 } },
      { code: a.session.code, role: "observer" },
    );

    const error = await watcher.session.calibrate(b.session.self.id, 100).then(
      () => null,
      (e: unknown) => e,
    );

    expect(error).toMatchObject({ code: "forbidden" });
  });

  test("a known distance the devices aren't at is rejected, not stored (real case: 40 cm told 100)", async () => {
    // On real devices a pair measured ~40 cm while calibrated as 100 cm, which solved a 119 cm
    // Self-offset; the next calibrations then chased it. No device has such an offset.
    const a = await join("A", { position: { x: 0, y: 0 } });
    const b = await join("B", { position: { x: 40, y: 0 } }, { code: a.session.code });

    const error = await a.session.calibrate(b.session.self.id, 100).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(CalibrationError);
    expect(error).toBeInstanceOf(BeepBeepError);
    const e = error as CalibrationError;
    expect(e.solvedCm).toBeGreaterThan(100);
    expect(Math.abs(e.measuredCm - 40)).toBeLessThan(TOLERANCE_CM);
    expect(e.message).toContain("100 cm apart");
    expect(a.session.self.selfOffsetCm).toBe(0);
    const after = await a.session.measure();
    expect(Math.abs(pair(after, a.session.self.id, b.session.self.id) - 40)).toBeLessThan(
      TOLERANCE_CM,
    );
  });

  test("a negative solved Self-offset is rejected, and maxSelfOffsetCm widens the limit", async () => {
    const a = await join("A", { position: { x: 0, y: 0 } });
    const b = await join("B", { position: { x: 100, y: 0 } }, { code: a.session.code });

    const tooFar = await a.session.calibrate(b.session.self.id, 60).catch((e: unknown) => e);
    expect(tooFar).toBeInstanceOf(CalibrationError);
    expect((tooFar as CalibrationError).solvedCm).toBeLessThan(0);
    expect(a.session.self.selfOffsetCm).toBe(0);

    const tooClose = await a.session.calibrate(b.session.self.id, 130).catch((e: unknown) => e);
    expect(tooClose).toBeInstanceOf(CalibrationError);
    const { selfOffsetCm } = await a.session.calibrate(b.session.self.id, 130, {
      maxSelfOffsetCm: 80,
    });
    expect(Math.abs(selfOffsetCm - 60)).toBeLessThan(TOLERANCE_CM * 2);
  });
});
