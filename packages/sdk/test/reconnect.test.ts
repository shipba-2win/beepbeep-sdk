import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  type BeepBeepClient,
  BeepBeepError,
  type BeepBeepSession,
  type ConnectionState,
  createBeepBeepClient,
  type ReconnectOptions,
  type RoundAborted,
  RoundAbortedError,
} from "../src/index";
import { DEFAULT_RECONNECT, reconnectDelayMs, resolveReconnect } from "../src/reconnect";
import { type FakeServer, startFakeServer } from "./fake-server";
import { stalledAudio, waitFor } from "./helpers";

const fakeAudio = stalledAudio();
const FAST: ReconnectOptions = { initialDelayMs: 20, maxDelayMs: 100 };

describe("reconnect policy", () => {
  test("delay grows by the factor and is capped", () => {
    const policy = { maxAttempts: 9, initialDelayMs: 100, maxDelayMs: 1000, factor: 2 };
    expect([1, 2, 3, 4, 5, 6].map((n) => reconnectDelayMs(n, policy))).toEqual([
      100, 200, 400, 800, 1000, 1000,
    ]);
  });

  test("defaults apply, and false or zero attempts turn it off", () => {
    expect(resolveReconnect(undefined)).toEqual(DEFAULT_RECONNECT);
    expect(resolveReconnect({ initialDelayMs: 5 })).toEqual({
      ...DEFAULT_RECONNECT,
      initialDelayMs: 5,
    });
    expect(resolveReconnect(false)).toBeNull();
    expect(resolveReconnect({ maxAttempts: 0 })).toBeNull();
  });
});

describe("reconnect and resume against the fake server", () => {
  let fake: FakeServer;
  const clients: BeepBeepSession[] = [];

  /** Create a client (device) and have it create or join a Session. */
  const device = async (
    reconnect: false | ReconnectOptions,
    name: string,
    code?: string,
  ): Promise<BeepBeepSession> => {
    const client: BeepBeepClient = createBeepBeepClient(
      { serverUrl: fake.url, reconnect },
      { audio: fakeAudio },
    );
    await client.unlockAudio();
    const session = code ? await client.join(code, { name }) : await client.create({ name });
    clients.push(session);
    await waitFor(() => session.self.status === "ready", `${name} ready`);
    return session;
  };
  const record = (session: BeepBeepSession) => {
    const states: ConnectionState[] = [];
    session.on("state", (s) => states.push(s));
    return states;
  };

  beforeEach(() => {
    fake = startFakeServer({ graceMs: 2000 });
  });
  afterEach(async () => {
    for (const s of clients.splice(0)) await s.leave();
    await fake.stop();
  });

  test("a dropped Peer resumes within the grace period with the same Peer id and stays in the Session", async () => {
    const a = await device(FAST, "A");
    const b = await device(FAST, "B", a.code);
    const { id } = b.self;
    const states = record(b);
    const seenByA: string[] = [];
    a.on("peers", (peers) => seenByA.push(peers.find((p) => p.id === id)?.status ?? "gone"));

    fake.dropConnection(id);
    await waitFor(() => states.includes("connected"), "B back");

    expect(states).toEqual(["reconnecting", "connected"]);
    expect(b.connection).toBe("connected");
    expect(b.self.id).toBe(id);
    expect(b.code).toBe(a.code);
    // The server answered `hello {resumeToken}` and the seat is live again for everyone.
    const hellos = fake.received.filter((m) => m.type === "hello");
    expect(hellos.at(-1)).toMatchObject({ type: "hello", resumeToken: expect.any(String) });
    await waitFor(() => b.peers.length === 2, "B sees both peers");
    await waitFor(() => a.peers.find((p) => p.id === id)?.status === "ready", "A sees B ready");
    expect(seenByA).toContain("disconnected");
    expect(seenByA.at(-1)).toBe("ready");
    expect(a.peers.map((p) => p.id).sort()).toEqual([a.self.id, id].sort());
  });

  test("a resumed Peer can drop and resume again (the resume token is renewed)", async () => {
    const a = await device(FAST, "A");
    const states = record(a);
    for (let i = 1; i <= 2; i++) {
      fake.dropConnection(a.self.id);
      await waitFor(() => states.filter((s) => s === "connected").length === i, `resume ${i}`);
    }
    expect(states).toEqual(["reconnecting", "connected", "reconnecting", "connected"]);
    const tokens = fake.received.flatMap((m) =>
      m.type === "hello" && m.resumeToken ? [m.resumeToken] : [],
    );
    expect(tokens).toHaveLength(2);
    expect(tokens[0]).not.toBe(tokens[1]);
  });

  test("when resume fails the client emits the error and goes to closed", async () => {
    // The server forgets the seat after 30 ms; the client's first attempt comes after 150 ms.
    await fake.stop();
    fake = startFakeServer({ graceMs: 30 });
    const a = await device({ initialDelayMs: 150 }, "A");
    const b = await device({ initialDelayMs: 150 }, "B", a.code);
    const errors: BeepBeepError[] = [];
    const states = record(b);
    b.on("error", (e) => errors.push(e));

    fake.dropConnection(b.self.id);
    await waitFor(() => b.connection === "closed", "B closed");

    expect(states).toEqual(["reconnecting", "closed"]);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(BeepBeepError);
    expect(errors[0]?.code).toBe("resume-failed");
    await waitFor(() => !a.peers.some((p) => p.id === b.self.id), "A drops B after the grace");
  });

  test("keeps retrying with growing waits while the server is unreachable, then resumes", async () => {
    const a = await device({ initialDelayMs: 30, maxDelayMs: 1000, maxAttempts: 20 }, "A");
    const states = record(a);
    fake.acceptConnections = false;
    const before = fake.connectionTimes.length;

    fake.dropConnection(a.self.id);
    await waitFor(() => fake.connectionTimes.length >= before + 4, "4 refused attempts");
    expect(a.connection).toBe("reconnecting");
    const t = fake.connectionTimes.slice(before, before + 4);
    const gaps = t.slice(1).map((x, i) => x - (t[i] ?? 0));
    // 30 ms, then 60, 120 (timers can run late, never early).
    expect(gaps[1]).toBeGreaterThan(gaps[0] ?? 0);
    expect(gaps[2]).toBeGreaterThan(gaps[1] ?? 0);

    fake.acceptConnections = true;
    await waitFor(() => a.connection === "connected", "A resumed");
    expect(states).toEqual(["reconnecting", "connected"]);
  });

  test("closed with 4001 (seat resumed on another connection): no reconnect, error and closed", async () => {
    const a = await device(FAST, "A");
    const b = await device(FAST, "B", a.code);
    const states = record(b);
    const errors: BeepBeepError[] = [];
    b.on("error", (e) => errors.push(e));
    const token = fake.resumeTokenOf(b.self.id);
    expect(token).toBeDefined();
    const hellosBefore = fake.received.filter((m) => m.type === "hello").length;

    // Someone else presents B's token: the server hands them the seat and closes B with 4001.
    const other = new WebSocket(fake.url);
    const welcomed = new Promise<{ resumed: boolean }>((resolve) => {
      other.onmessage = (event) => {
        const message = JSON.parse(String(event.data));
        if (message.type === "welcome") resolve(message);
      };
    });
    await new Promise((resolve) => {
      other.onopen = resolve;
    });
    other.send(JSON.stringify({ type: "hello", v: 1, resumeToken: token }));
    expect((await welcomed).resumed).toBe(true);
    await waitFor(() => b.connection === "closed", "B closed");
    // Give a wrongly scheduled reconnect (20 ms) time to happen.
    await new Promise((r) => setTimeout(r, 150));

    expect(states).toEqual(["closed"]);
    expect(errors.map((e) => e.code)).toEqual(["resume-failed"]);
    expect(fake.received.filter((m) => m.type === "hello")).toHaveLength(hellosBefore + 1);
    other.close();
  });

  test("gives up with an error after maxAttempts", async () => {
    const a = await device({ initialDelayMs: 10, maxAttempts: 3 }, "A");
    const errors: BeepBeepError[] = [];
    const states = record(a);
    a.on("error", (e) => errors.push(e));
    fake.acceptConnections = false;
    const before = fake.connectionTimes.length;

    fake.dropConnection(a.self.id);
    await waitFor(() => a.connection === "closed", "A closed");

    expect(fake.connectionTimes.length - before).toBe(3);
    expect(states).toEqual(["reconnecting", "closed"]);
    expect(errors.map((e) => e.code)).toEqual(["internal"]);
  });

  test("leave() while reconnecting stops the retries and closes", async () => {
    const a = await device({ initialDelayMs: 30 }, "A");
    const states = record(a);
    fake.acceptConnections = false;
    fake.dropConnection(a.self.id);
    await waitFor(() => a.connection === "reconnecting", "reconnecting");

    await a.leave();
    const attempts = fake.connectionTimes.length;
    await new Promise((r) => setTimeout(r, 150));

    expect(a.connection).toBe("closed");
    expect(states).toEqual(["reconnecting", "closed"]);
    expect(fake.connectionTimes.length).toBe(attempts);
  });

  test("an intentional leave never reconnects", async () => {
    const a = await device(FAST, "A");
    const states = record(a);
    await a.leave();
    await new Promise((r) => setTimeout(r, 100));
    expect(states).toEqual(["closed"]);
    expect(fake.received.filter((m) => m.type === "hello")).toHaveLength(1);
  });

  test("audio unlocked while reconnecting is announced once the seat is back", async () => {
    const client = createBeepBeepClient(
      { serverUrl: fake.url, reconnect: { initialDelayMs: 100 } },
      { audio: fakeAudio },
    );
    const a = await client.create({ name: "A" });
    clients.push(a);
    fake.dropConnection(a.self.id);
    await waitFor(() => a.connection === "reconnecting", "reconnecting");
    await client.unlockAudio();
    await waitFor(() => a.connection === "connected", "resumed");
    await waitFor(() => a.self.status === "ready", "ready after resume");
  });

  describe("Rounds", () => {
    test("a pending measure() rejects cleanly when this Peer drops", async () => {
      const a = await device({ ...FAST, maxAttempts: 5 }, "A");
      await device(FAST, "B", a.code);
      const measure = a.measure();
      const outcome = measure.then(
        () => null,
        (e: unknown) => e,
      );
      await waitFor(() => a.roundPhase !== "idle", "Round running");

      fake.dropConnection(a.self.id);

      const error = await outcome;
      expect(error).toBeInstanceOf(BeepBeepError);
      expect(error).not.toBeInstanceOf(RoundAbortedError);
      // The server aborted the Round; after resuming, A sees no Round running.
      await waitFor(() => a.connection === "connected", "A resumed");
      await waitFor(() => a.roundPhase === "idle", "Round cleared");
    });

    test("measure() rejects while reconnecting", async () => {
      const a = await device({ initialDelayMs: 200 }, "A");
      fake.dropConnection(a.self.id);
      await waitFor(() => a.connection === "reconnecting", "reconnecting");
      await expect(a.measure()).rejects.toBeInstanceOf(BeepBeepError);
    });

    test("round.aborted with peer-dropped reaches the other members and rejects their measure()", async () => {
      const a = await device(FAST, "A");
      const b = await device(FAST, "B", a.code);
      const c = await device(FAST, "C", a.code);
      const abortedAtB: RoundAborted[] = [];
      const abortedAtC: RoundAborted[] = [];
      b.on("aborted", (e) => abortedAtB.push(e));
      c.on("aborted", (e) => abortedAtC.push(e));
      const measure = a.measure();
      const outcome = measure.then(
        () => null,
        (e: unknown) => e,
      );
      await waitFor(() => c.roundPhase !== "idle", "Round running");

      fake.dropConnection(c.self.id);

      const error = await outcome;
      expect(error).toBeInstanceOf(RoundAbortedError);
      expect(error).toMatchObject({ reason: "peer-dropped", peerId: c.self.id });
      await waitFor(() => abortedAtB.length === 1, "B told");
      expect(abortedAtB[0]).toMatchObject({ reason: "peer-dropped", peerId: c.self.id });
      expect(abortedAtC).toHaveLength(0); // the dropped Peer was not connected to hear it
      await waitFor(() => a.roundPhase === "idle", "Round cleared");
      expect(b.roundPhase).toBe("idle");
    });
  });
});
