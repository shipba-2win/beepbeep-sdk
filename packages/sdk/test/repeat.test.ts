import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  type BeepBeepSession,
  createBeepBeepClient,
  RoundAbortedError,
  type RoundResult,
} from "../src/index";
import { type FakeServer, startFakeServer } from "./fake-server";
import { waitFor } from "./helpers";
import { type SimulatedDeviceOptions, SimulatedRoom } from "./simulated-room";

const TRUTH_CM = 150;

describe("repeated measurements", () => {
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

  const join = async (name: string, options: SimulatedDeviceOptions, code?: string) => {
    const client = createBeepBeepClient({ serverUrl: fake.url }, { audio: room.device(options) });
    await client.unlockAudio();
    const session = code ? await client.join(code, { name }) : await client.create({ name });
    sessions.push(session);
    await waitFor(() => session.self.status === "ready", `${name} ready`);
    return session;
  };

  const pair = (a: BeepBeepSession, b: BeepBeepSession) => {
    return async (cm: { a: string; b: string; cm: number }[]) =>
      cm.find(
        (d) => (d.a === a.self.id && d.b === b.self.id) || (d.a === b.self.id && d.b === a.self.id),
      )?.cm ?? Number.NaN;
  };

  test("one corrupted Round in three (+40 cm reflection pick) is rejected: within 2 cm of truth", async () => {
    // B hears A's Chirp 80 cm late in its second recording, which adds 40 cm to that Round.
    const a = await join("A", { position: { x: 0, y: 0 } });
    const b = await join(
      "B",
      { position: { x: TRUTH_CM, y: 0 }, reflectionCm: (n) => (n === 1 ? 80 : 0) },
      a.code,
    );
    const rounds: RoundResult[] = [];
    a.on("round", (r) => rounds.push(r));

    const result = await a.measure({ repeats: 3 });

    const of = pair(a, b);
    const each = await Promise.all(result.rounds.map((r) => of(r.distances)));
    expect(Math.max(...each) - Math.min(...each)).toBeGreaterThan(30);
    const [p] = result.pairs;
    expect(p?.agreeing).toBe(2);
    expect(p?.rounds).toBe(3);
    expect(Math.abs((p?.cm ?? Number.NaN) - TRUTH_CM)).toBeLessThan(2);
    expect(Math.abs((await of(result.distances)) - TRUTH_CM)).toBeLessThan(2);
    expect(result.retries).toBe(0);
    expect(rounds).toHaveLength(3);
  });

  test("an aborted Round is retried within the budget", async () => {
    // B stays silent for its first Chirp: Round 1 aborts, the next three succeed.
    const a = await join("A", { position: { x: 0, y: 0 } });
    await join("B", { position: { x: TRUTH_CM, y: 0 }, mutedWhen: (n) => n === 0 }, a.code);

    const result = await a.measure({ repeats: 3, maxRetries: 1 });

    expect(result.retries).toBe(1);
    expect(result.rounds).toHaveLength(3);
    expect(Math.abs((result.pairs[0]?.cm ?? Number.NaN) - TRUTH_CM)).toBeLessThan(2);
  });

  test("when the retry budget runs out, measure rejects with the last abort reason", async () => {
    const a = await join("A", { position: { x: 0, y: 0 } });
    const b = await join("B", { position: { x: TRUTH_CM, y: 0 }, mutedWhen: () => true }, a.code);
    const aborts: string[] = [];
    a.on("aborted", (e) => aborts.push(e.reason));

    const error = await a.measure({ repeats: 3, maxRetries: 1 }).then(
      () => null,
      (e: unknown) => e,
    );

    expect(error).toBeInstanceOf(RoundAbortedError);
    expect(error).toMatchObject({ reason: "low-confidence" });
    expect(aborts).toEqual(["low-confidence", "low-confidence"]);
    expect(b.self.id).toBeTruthy();
  });

  test("repeats defaults to 1: one Round, and an abort rejects without retrying", async () => {
    const a = await join("A", { position: { x: 0, y: 0 } });
    await join("B", { position: { x: TRUTH_CM, y: 0 }, mutedWhen: (n) => n === 0 }, a.code);
    const rounds: RoundResult[] = [];
    a.on("round", (r) => rounds.push(r));

    const aborted = await a.measure({}).then(
      () => null,
      (e: unknown) => e,
    );
    expect(aborted).toBeInstanceOf(RoundAbortedError);
    await waitFor(() => a.roundPhase === "idle", "Round cleared");

    const result = await a.measure({});
    expect(result.rounds).toHaveLength(1);
    expect(result.pairs[0]).toMatchObject({ agreeing: 1, rounds: 1, spreadCm: 0 });
    expect(rounds).toHaveLength(1);
  });

  test("rejects an invalid repeats before running a Round", async () => {
    const a = await join("A", { position: { x: 0, y: 0 } });
    await join("B", { position: { x: TRUTH_CM, y: 0 } }, a.code);
    for (const repeats of [0, 1.5, 1000]) {
      const error = await a.measure({ repeats }).then(
        () => null,
        (e: unknown) => e,
      );
      expect(error).toMatchObject({ code: "invalid-message" });
    }
  });

  test("calibrate({ repeats: 3 }) solves the Self-offset from the combined distance despite an outlier", async () => {
    const a = await join("A", { position: { x: 0, y: 0 }, selfOffsetCm: 20 });
    await join(
      "B",
      { position: { x: TRUTH_CM, y: 0 }, reflectionCm: (n) => (n === 0 ? 80 : 0) },
      a.code,
    );
    const b = a.peers.find((p) => p.id !== a.self.id);

    const { selfOffsetCm } = await a.calibrate(b?.id ?? "", TRUTH_CM, { repeats: 3 });

    expect(Math.abs(selfOffsetCm - 20)).toBeLessThan(4);
    await waitFor(() => a.self.selfOffsetCm === selfOffsetCm, "offset announced");
  });
});
