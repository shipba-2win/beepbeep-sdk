import { describe, expect, test } from "bun:test";
import { DEFAULT_CHIRP_SPEC, NEAR_ULTRASONIC_CHIRP_SPEC } from "@beep-beep/sdk";
import { createRoomFollower, type RoomDeps } from "./room";
import { handleRoom } from "./room-server";
import { createRoomStore } from "./room-store";

/** Pages as in-memory devices that share one room store and one fake Session registry. */
function setUp() {
  const store = createRoomStore({ chirp: DEFAULT_CHIRP_SPEC });
  const sessions = new Map<string, true>();
  let next = 1;
  const roomFetch = (async (input: string, init: RequestInit) => {
    const req = new Request(`http://x${input}`, init);
    return (await handleRoom(req, new URL(req.url), store)) as Response;
  }) as unknown as typeof fetch;

  const device = (id: string) => {
    const state: { code: string | null; chirp: unknown } = {
      code: null as string | null,
      chirp: null,
    };
    const deps: RoomDeps = {
      deviceId: id,
      currentCode: () => state.code,
      create: async (chirp) => {
        const code = `S${next++}`;
        sessions.set(code, true);
        state.code = code;
        state.chirp = chirp;
        return code;
      },
      join: async (code) => {
        if (!sessions.has(code))
          throw Object.assign(new Error("gone"), { code: "session-not-found" });
        state.code = code;
      },
      log: () => {},
      fetch: roomFetch,
      openFeed: (onState) => {
        onState(store.state());
        return store.subscribe(onState);
      },
      recheckMs: 20,
    };
    return { state, follower: createRoomFollower(deps) };
  };
  return { store, sessions, device };
}

const settle = () => new Promise((r) => setTimeout(r, 120));

describe("room follower", () => {
  test("three pages opened together end up in one Session, created once", async () => {
    const { device, sessions } = setUp();
    const pages = [device("a"), device("b"), device("c")];
    for (const p of pages) p.follower.start();
    await settle();
    expect(sessions.size).toBe(1);
    expect(new Set(pages.map((p) => p.state.code)).size).toBe(1);
    expect(pages[0]?.state.code).not.toBeNull();
    for (const p of pages) p.follower.stop();
  });

  test("switching the Chirp on one page moves every page to a new Session with that Chirp", async () => {
    const { device, sessions, store } = setUp();
    const pages = [device("a"), device("b"), device("c")];
    for (const p of pages) p.follower.start();
    await settle();
    const old = pages[0]?.state.code;
    await pages[1]?.follower.switchChirp(NEAR_ULTRASONIC_CHIRP_SPEC);
    await settle();
    const codes = new Set(pages.map((p) => p.state.code));
    expect(codes.size).toBe(1);
    expect([...codes][0]).not.toBe(old);
    expect(sessions.size).toBe(2);
    expect(store.state().chirp).toEqual(NEAR_ULTRASONIC_CHIRP_SPEC);
    expect(pages[1]?.state.chirp).toEqual(NEAR_ULTRASONIC_CHIRP_SPEC);
    for (const p of pages) p.follower.stop();
  });

  test("a room whose Session is gone is recreated by the next page", async () => {
    const { device, sessions, store } = setUp();
    store.claim("zz");
    store.publish("zz", "DEAD", DEFAULT_CHIRP_SPEC);
    const page = device("a");
    page.follower.start();
    await settle();
    expect(page.state.code).not.toBe("DEAD");
    expect(page.state.code).not.toBeNull();
    expect(sessions.size).toBe(1);
    page.follower.stop();
  });

  test("a page whose Session ended rejoins the room on the next check", async () => {
    const { device } = setUp();
    const [a, b] = [device("a"), device("b")];
    a.follower.start();
    b.follower.start();
    await settle();
    const code = a.state.code;
    b.state.code = null; // its connection closed
    await settle();
    expect(String(b.state.code)).toBe(String(code));
    a.follower.stop();
    b.follower.stop();
  });

  test("a stopped follower does nothing", async () => {
    const { device, sessions } = setUp();
    const page = device("a");
    await settle();
    expect(page.follower.following).toBe(false);
    expect(sessions.size).toBe(0);
  });
});
