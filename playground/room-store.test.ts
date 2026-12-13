import { describe, expect, test } from "bun:test";
import { DEFAULT_CHIRP_SPEC, NEAR_ULTRASONIC_CHIRP_SPEC } from "@beep-beep/sdk";
import { createRoomStore, type RoomState } from "./room-store";

const setUp = () => {
  const clock = { t: 1_000 };
  const store = createRoomStore({
    chirp: DEFAULT_CHIRP_SPEC,
    claimTtlMs: 10_000,
    now: () => clock.t,
  });
  return { store, clock };
};

describe("room store", () => {
  test("starts empty with the default Chirp", () => {
    const { store } = setUp();
    expect(store.state()).toMatchObject({ code: null, chirp: DEFAULT_CHIRP_SPEC, creator: null });
  });

  test("the first device to claim creates, the others wait", () => {
    const { store } = setUp();
    expect(store.claim("a").action).toBe("create");
    expect(store.claim("b").action).toBe("wait");
    expect(store.claim("c").action).toBe("wait");
    expect(store.state().creator).toBe("a");
  });

  test("the creator asking again still creates; once published everyone joins", () => {
    const { store } = setUp();
    store.claim("a");
    expect(store.claim("a").action).toBe("create");
    store.publish("a", "ABC123", DEFAULT_CHIRP_SPEC);
    expect(store.state()).toMatchObject({ code: "ABC123", creator: null });
    for (const id of ["a", "b", "c"]) {
      expect(store.claim(id)).toMatchObject({ action: "join", state: { code: "ABC123" } });
    }
  });

  test("a creator that never publishes loses the claim after the TTL", () => {
    const { store, clock } = setUp();
    store.claim("a");
    clock.t += 9_999;
    expect(store.claim("b").action).toBe("wait");
    clock.t += 2;
    expect(store.state().creator).toBeNull();
    expect(store.claim("b").action).toBe("create");
    expect(store.claim("a").action).toBe("wait");
  });

  test("release frees the claim for someone else, only for its holder", () => {
    const { store } = setUp();
    store.claim("a");
    store.release("b");
    expect(store.claim("b").action).toBe("wait");
    store.release("a");
    expect(store.claim("b").action).toBe("create");
  });

  test("a Session that is gone is cleared once; the next device recreates it", () => {
    const { store } = setUp();
    store.claim("a");
    store.publish("a", "ABC123", DEFAULT_CHIRP_SPEC);
    store.gone("ABC123");
    expect(store.state().code).toBeNull();
    expect(store.claim("b").action).toBe("create");
    store.publish("b", "ZZZ999", DEFAULT_CHIRP_SPEC);
    // A late report about the old code must not clear the new Session.
    store.gone("ABC123");
    expect(store.state().code).toBe("ZZZ999");
  });

  test("switching the Chirp clears the code and makes the requester the creator", () => {
    const { store } = setUp();
    store.claim("a");
    store.publish("a", "ABC123", DEFAULT_CHIRP_SPEC);
    const next = store.switchChirp("b", NEAR_ULTRASONIC_CHIRP_SPEC);
    expect(next).toMatchObject({ code: null, chirp: NEAR_ULTRASONIC_CHIRP_SPEC, creator: "b" });
    expect(store.claim("a").action).toBe("wait");
    expect(store.claim("b").action).toBe("create");
    store.publish("b", "NEW456", NEAR_ULTRASONIC_CHIRP_SPEC);
    expect(store.claim("a")).toMatchObject({
      action: "join",
      state: { code: "NEW456", chirp: NEAR_ULTRASONIC_CHIRP_SPEC },
    });
  });

  test("switching to the Chirp already in use changes nothing", () => {
    const { store } = setUp();
    store.claim("a");
    store.publish("a", "ABC123", DEFAULT_CHIRP_SPEC);
    const before = store.state();
    expect(store.switchChirp("b", { ...DEFAULT_CHIRP_SPEC })).toEqual(before);
  });

  test("if the switching device dies, another one takes over after the TTL with the new Chirp", () => {
    const { store, clock } = setUp();
    store.claim("a");
    store.publish("a", "ABC123", DEFAULT_CHIRP_SPEC);
    store.switchChirp("b", NEAR_ULTRASONIC_CHIRP_SPEC);
    clock.t += 10_001;
    expect(store.claim("a")).toMatchObject({
      action: "create",
      state: { chirp: NEAR_ULTRASONIC_CHIRP_SPEC },
    });
  });

  test("two devices switching at once: the last write wins and everyone follows its code", () => {
    const { store } = setUp();
    store.claim("a");
    store.publish("a", "ABC123", DEFAULT_CHIRP_SPEC);
    store.switchChirp("b", NEAR_ULTRASONIC_CHIRP_SPEC);
    store.switchChirp("c", DEFAULT_CHIRP_SPEC);
    expect(store.state()).toMatchObject({ code: null, creator: "c", chirp: DEFAULT_CHIRP_SPEC });
    store.publish("b", "BBB222", NEAR_ULTRASONIC_CHIRP_SPEC);
    store.publish("c", "CCC333", DEFAULT_CHIRP_SPEC);
    expect(store.state()).toMatchObject({ code: "CCC333", chirp: DEFAULT_CHIRP_SPEC });
  });

  test("subscribers hear every change, and stop after unsubscribing", () => {
    const { store } = setUp();
    const seen: RoomState[] = [];
    const stop = store.subscribe((s) => seen.push(s));
    store.claim("a");
    store.publish("a", "ABC123", DEFAULT_CHIRP_SPEC);
    store.claim("b"); // join: no change
    expect(seen.map((s) => [s.rev, s.code])).toEqual([
      [1, null],
      [2, "ABC123"],
    ]);
    stop();
    store.gone("ABC123");
    expect(seen).toHaveLength(2);
  });
});
