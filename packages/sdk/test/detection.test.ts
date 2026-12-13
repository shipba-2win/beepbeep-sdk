import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  type BeepBeepClientOptions,
  type BeepBeepSession,
  createBeepBeepClient,
} from "../src/index";
import { type FakeServer, startFakeServer } from "./fake-server";
import { waitFor } from "./helpers";
import { SimulatedRoom } from "./simulated-room";

describe("detection settings", () => {
  let fake: FakeServer;
  const sessions: BeepBeepSession[] = [];

  beforeEach(() => {
    fake = startFakeServer({ slotMs: 120 });
  });

  afterEach(async () => {
    await Promise.all(sessions.splice(0).map((s) => s.leave()));
    await fake.stop();
  });

  /** Two Peers 150 cm apart; A is given `detection`. Resolves with how many Chirps each report holds. */
  const detectionsReportedByA = async (detection: BeepBeepClientOptions["detection"]) => {
    const room = new SimulatedRoom();
    const open = async (
      name: string,
      x: number,
      extra: Partial<BeepBeepClientOptions>,
      code?: string,
    ) => {
      const client = createBeepBeepClient(
        { serverUrl: fake.url, ...extra },
        { audio: room.device({ position: { x, y: 0 } }) },
      );
      await client.unlockAudio();
      const session = code ? await client.join(code, { name }) : await client.create({ name });
      sessions.push(session);
      await waitFor(() => session.self.status === "ready", `${name} ready`);
      return session;
    };
    const a = await open("A", 0, detection ? { detection } : {});
    await open("B", 150, {}, a.code);
    await a.measure().catch(() => {});
    // Both devices report; A's detections are the ones its own settings shaped.
    return fake.received.flatMap((m) => (m.type === "round.report" ? [m.detections.length] : []));
  };

  test("a custom option reaches detection: a huge minSeparation leaves only one Chirp per recording", async () => {
    const counts = await detectionsReportedByA({ minSeparation: 10_000_000 });
    expect(counts.length).toBe(2);
    expect(counts).toContain(1);
  });

  test("omitting it, or passing an empty object, changes nothing: both Chirps are found", async () => {
    expect(await detectionsReportedByA(undefined)).toEqual([2, 2]);
    await fake.stop();
    fake = startFakeServer({ slotMs: 120 });
    expect(await detectionsReportedByA({})).toEqual([2, 2]);
  });
});
