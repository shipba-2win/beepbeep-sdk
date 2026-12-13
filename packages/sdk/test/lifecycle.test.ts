import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  type BeepBeepClient,
  BeepBeepError,
  type BeepBeepSession,
  type ConnectionState,
  createBeepBeepClient,
  createMockClient,
  NEAR_ULTRASONIC_CHIRP_SPEC,
  type Peer,
  type PeerId,
  type PeerRole,
  SessionCode,
} from "../src/index";
import { type FakeServer, startFakeServer } from "./fake-server";
import { stalledAudio, waitFor } from "./helpers";

const fakeAudio = stalledAudio();

/** Another device in the Session under test. */
interface Member {
  peerId: PeerId;
  /** Leave the Session cleanly. */
  leave(): Promise<void>;
  /** Vanish without saying goodbye. */
  disconnect(): Promise<void>;
}

/** What each implementation must provide so the same lifecycle test can drive it. */
interface World {
  /** The client under test (device A). */
  client: BeepBeepClient;
  /** A well-formed code no Session has. */
  unknownCode: SessionCode;
  /** Add another device to A's Session. Peers arrive `ready`, Observers `connected`. */
  addMember(session: BeepBeepSession, name: string, role: PeerRole): Promise<Member>;
  stop(): Promise<void>;
}

const mockWorld = async (): Promise<World> => {
  const client = createMockClient({ latencyMs: 0, seed: 7, otherPeers: 0, strictJoin: true });
  return {
    client,
    unknownCode: "ZZZZZ9",
    async addMember(_session, name, role) {
      const peer = client.simulate.addPeer(name, role);
      const gone = async () => client.simulate.removePeer(peer.id);
      return { peerId: peer.id, leave: gone, disconnect: gone };
    },
    async stop() {},
  };
};

const realWorld = async (): Promise<World> => {
  const fake = startFakeServer();
  const make = () => createBeepBeepClient({ serverUrl: fake.url }, { audio: fakeAudio });
  return {
    client: make(),
    unknownCode: "ZZZZZ9",
    async addMember(session, name, role) {
      const other = make();
      if (role === "peer") await other.unlockAudio();
      const joined = await other.join(session.code, { name, role });
      return {
        peerId: joined.self.id,
        leave: () => joined.leave(),
        disconnect: async () => fake.dropConnection(joined.self.id),
      };
    },
    stop: () => fake.stop(),
  };
};

const find = (peers: readonly Peer[], id: PeerId) => peers.find((p) => p.id === id);
/** True once the member is gone or marked disconnected. */
const inactive = (peers: readonly Peer[], id: PeerId) => {
  const p = find(peers, id);
  return !p || p.status === "disconnected";
};

for (const [label, makeWorld] of [
  ["mock client", mockWorld],
  ["real client", realWorld],
] as const) {
  describe(`session lifecycle: ${label}`, () => {
    let world: World;
    beforeEach(async () => {
      world = await makeWorld();
    });
    afterEach(async () => {
      await world.stop();
    });

    test("create gives a valid code, self, the Chirp Spec and a connected state", async () => {
      const session = await world.client.create({
        name: "Laptop",
        chirp: NEAR_ULTRASONIC_CHIRP_SPEC,
      });
      expect(SessionCode.safeParse(session.code).success).toBe(true);
      expect(session.chirp).toEqual(NEAR_ULTRASONIC_CHIRP_SPEC);
      expect(session.self).toMatchObject({ name: "Laptop", role: "peer" });
      expect(session.peers.map((p) => p.id)).toContain(session.self.id);
      expect(session.connection).toBe("connected");
      await session.leave();
    });

    test("unlockAudio makes this Peer ready and emits peers", async () => {
      const session = await world.client.create({ name: "Laptop" });
      expect(session.self.status).toBe("connected");
      const seen: Peer[][] = [];
      session.on("peers", (peers) => seen.push([...peers]));
      await world.client.unlockAudio();
      await waitFor(() => session.self.status === "ready", "self ready");
      await waitFor(() => seen.length > 0, "peers event");
      expect(find(seen.at(-1) ?? [], session.self.id)?.status).toBe("ready");
      await session.leave();
    });

    test("a Peer and an Observer joining by code appear in peers with roles and statuses", async () => {
      await world.client.unlockAudio();
      const session = await world.client.create({ name: "A" });
      const events: (readonly Peer[])[] = [];
      session.on("peers", (peers) => events.push(peers));

      const b = await world.addMember(session, "B", "peer");
      const observer = await world.addMember(session, "Obs", "observer");

      const peers = await waitFor(
        () => find(session.peers, observer.peerId) && session.peers,
        "observer in peers",
      );
      expect(peers).toHaveLength(3);
      expect(session.self).toMatchObject({ role: "peer", status: "ready" });
      expect(find(peers, b.peerId)).toMatchObject({ name: "B", role: "peer", status: "ready" });
      expect(find(peers, observer.peerId)).toMatchObject({
        name: "Obs",
        role: "observer",
        status: "connected",
      });
      expect(events.length).toBeGreaterThanOrEqual(2);
      expect(events.at(-1)).toEqual(session.peers);
      await session.leave();
    });

    test("joining an unknown code rejects with session-not-found", async () => {
      const error = await world.client.join(world.unknownCode, { name: "B" }).then(
        () => null,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(BeepBeepError);
      expect((error as BeepBeepError).code).toBe("session-not-found");
    });

    test("a member leaving updates peers", async () => {
      const session = await world.client.create({ name: "A" });
      const b = await world.addMember(session, "B", "peer");
      await waitFor(() => find(session.peers, b.peerId), "B in peers");
      const events: (readonly Peer[])[] = [];
      session.on("peers", (peers) => events.push(peers));

      await b.leave();

      await waitFor(() => find(session.peers, b.peerId) === undefined, "B removed");
      expect(find(events.at(-1) ?? [], b.peerId)).toBeUndefined();
      expect(find(session.peers, session.self.id)).toBeDefined();
      await session.leave();
    });

    test("a member disconnecting updates peers", async () => {
      const session = await world.client.create({ name: "A" });
      const b = await world.addMember(session, "B", "peer");
      await waitFor(() => find(session.peers, b.peerId), "B in peers");
      const events: (readonly Peer[])[] = [];
      session.on("peers", (peers) => events.push(peers));

      await b.disconnect();

      await waitFor(() => inactive(session.peers, b.peerId), "B inactive");
      expect(events.length).toBeGreaterThan(0);
      expect(inactive(events.at(-1) ?? [], b.peerId)).toBe(true);
      await session.leave();
    });

    test("leave closes the session and emits state closed", async () => {
      const session = await world.client.create({ name: "A" });
      const states: ConnectionState[] = [];
      session.on("state", (s) => states.push(s));
      await session.leave();
      expect(session.connection).toBe("closed");
      expect(states).toEqual(["closed"]);
      await session.leave(); // idempotent
      expect(states).toEqual(["closed"]);
    });
  });
}

describe("session lifecycle: real client against the fake server", () => {
  let fake: FakeServer;
  const make = (opts: { serverUrl?: string; reconnect?: false } = {}) =>
    createBeepBeepClient(
      {
        serverUrl: opts.serverUrl ?? fake.url,
        ...(opts.reconnect === undefined ? {} : { reconnect: opts.reconnect }),
      },
      { audio: fakeAudio },
    );

  beforeEach(() => {
    fake = startFakeServer();
  });
  afterEach(async () => {
    await fake.stop();
  });

  test("A creates, B joins by code, an Observer joins: all see the same state", async () => {
    const clientA = make();
    await clientA.unlockAudio();
    const a = await clientA.create({ name: "A", chirp: NEAR_ULTRASONIC_CHIRP_SPEC });

    const clientB = make();
    await clientB.unlockAudio();
    const b = await clientB.join(a.code, { name: "B" });
    const obs = await make().join(a.code, { name: "Obs", role: "observer" });

    const all = [a, b, obs];
    await waitFor(() => all.every((s) => s.peers.length === 3), "everyone sees 3 members");
    await waitFor(
      () => all.every((s) => s.peers.find((p) => p.id === a.self.id)?.status === "ready"),
      "A ready everywhere",
    );
    await waitFor(
      () => all.every((s) => s.peers.find((p) => p.id === b.self.id)?.status === "ready"),
      "B ready everywhere",
    );

    for (const s of all) {
      expect(s.code).toBe(a.code);
      expect(s.chirp).toEqual(NEAR_ULTRASONIC_CHIRP_SPEC);
      expect(s.peers).toEqual(a.peers);
    }
    expect(a.peers.map((p) => [p.name, p.role, p.status])).toEqual([
      ["A", "peer", "ready"],
      ["B", "peer", "ready"],
      ["Obs", "observer", "connected"],
    ]);
    expect(obs.self.id).not.toBe(a.self.id);
    expect(b.self.id).not.toBe(a.self.id);
    for (const s of all) await s.leave();
  });

  test("leaving and disconnecting update everyone's peers", async () => {
    const a = await make().create({ name: "A" });
    const b = await make().join(a.code, { name: "B" });
    const c = await make({ reconnect: false }).join(a.code, { name: "C" });
    await waitFor(() => [a, b, c].every((s) => s.peers.length === 3), "3 members");

    await b.leave();
    for (const s of [a, c]) {
      await waitFor(() => s.peers.length === 2, "B removed");
      expect(s.peers.map((p) => p.name)).toEqual(["A", "C"]);
    }

    fake.dropConnection(c.self.id);
    for (const s of [a]) {
      await waitFor(() => s.peers.find((p) => p.id === c.self.id)?.status === "disconnected", "C");
    }
    await waitFor(() => c.connection === "closed", "C notices the drop");
    await a.leave();
  });

  test("with reconnect off, an unexpected disconnect sets connection to closed and emits state", async () => {
    const a = await make({ reconnect: false }).create({ name: "A" });
    const states: ConnectionState[] = [];
    a.on("state", (s) => states.push(s));
    fake.dropConnection(a.self.id);
    await waitFor(() => states.length > 0, "state event");
    expect(states).toEqual(["closed"]);
    expect(a.connection).toBe("closed");
  });

  test("invalid server messages surface as error events and the client keeps working", async () => {
    const a = await make().create({ name: "A" });
    const errors: BeepBeepError[] = [];
    a.on("error", (e) => errors.push(e));

    fake.sendRaw(a.self.id, "this is not json");
    fake.sendRaw(a.self.id, JSON.stringify({ type: "session.state", state: { code: "nope" } }));
    fake.sendRaw(a.self.id, JSON.stringify({ type: 42 }));

    await waitFor(() => errors.length === 3, "3 error events");
    for (const e of errors) {
      expect(e).toBeInstanceOf(BeepBeepError);
      expect(e.code).toBe("invalid-message");
    }
    expect(a.connection).toBe("connected");
    expect(a.peers).toHaveLength(1); // the bad session.state was not applied

    // Still works: a new member shows up.
    const b = await make().join(a.code, { name: "B" });
    await waitFor(() => a.peers.length === 2, "B joins after the bad messages");
    await b.leave();
    await a.leave();
  });

  test("messages of an unknown type are ignored; malformed known types are still errors", async () => {
    const a = await make().create({ name: "A" });
    const errors: BeepBeepError[] = [];
    a.on("error", (e) => errors.push(e));

    // e.g. a newer server's peer.motion; then a malformed known type, which is still an error.
    fake.sendRaw(a.self.id, JSON.stringify({ type: "peer.motion", peerId: "p_x", sample: {} }));
    fake.sendRaw(a.self.id, JSON.stringify({ type: "no-such-message" }));
    fake.sendRaw(a.self.id, JSON.stringify({ type: "pong", t: "not a number" }));

    await waitFor(() => errors.length === 1, "1 error event");
    expect(errors[0]?.code).toBe("invalid-message");
    expect(errors[0]?.message).toContain("Invalid server message");
    expect(a.connection).toBe("connected");
    await a.leave();
  });

  test("server error messages not tied to a call surface as typed error events", async () => {
    const a = await make().create({ name: "A" });
    const errors: BeepBeepError[] = [];
    a.on("error", (e) => errors.push(e));
    fake.sendRaw(
      a.self.id,
      JSON.stringify({ type: "error", code: "busy", message: "A Round is already running" }),
    );
    await waitFor(() => errors.length === 1, "error event");
    expect(errors[0]).toMatchObject({ code: "busy", message: "A Round is already running" });
  });

  test("an observer never sends peer.ready, even after unlockAudio", async () => {
    const client = make();
    const host = await make().create({ name: "A" });
    const obs = await client.join(host.code, { name: "Obs", role: "observer" });
    await client.unlockAudio();
    expect(obs.self.status).toBe("connected");
    expect(fake.received.some((m) => m.type === "peer.ready")).toBe(false);
    await obs.leave();
    await host.leave();
  });

  test("peer.ready carries the sample rate and the configured Self-offset", async () => {
    const client = createBeepBeepClient(
      { serverUrl: fake.url, selfOffsetCm: 12 },
      { audio: stalledAudio(44_100) },
    );
    const a = await client.create({ name: "A" });
    await client.unlockAudio();
    await waitFor(() => a.self.status === "ready", "ready");
    expect(a.self).toMatchObject({ sampleRate: 44_100, selfOffsetCm: 12 });
    await a.leave();
  });

  test("joining after unlockAudio is ready right away; a second create leaves the first", async () => {
    const client = make();
    await client.unlockAudio();
    const first = await client.create({ name: "A" });
    await waitFor(() => first.self.status === "ready", "ready");
    const second = await client.create({ name: "A2" });
    expect(first.connection).toBe("closed");
    expect(second.code).not.toBe(first.code);
    await waitFor(() => second.self.status === "ready", "ready in the second session");
    await second.leave();
  });

  test("create rejects with a BeepBeepError when the server is unreachable", async () => {
    const dead = startFakeServer();
    const url = dead.url;
    await dead.stop();
    const error = await make({ serverUrl: url })
      .create({ name: "A" })
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect(error).toBeInstanceOf(BeepBeepError);
  });

  test("measure rejects with the server's error when the Round can't start", async () => {
    const a = await make().create({ name: "A" });
    await expect(a.measure()).rejects.toMatchObject({ code: "not-enough-peers" });
    await a.leave();
  });
});
