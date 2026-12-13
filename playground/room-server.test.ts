import { describe, expect, test } from "bun:test";
import { DEFAULT_CHIRP_SPEC, NEAR_ULTRASONIC_CHIRP_SPEC } from "@beep-beep/sdk";
import { handleRoom } from "./room-server";
import { createRoomStore } from "./room-store";

const call = async (store: ReturnType<typeof createRoomStore>, method: string, body?: unknown) => {
  const req = new Request("http://x/dev/room", {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const res = await handleRoom(req, new URL(req.url), store);
  return { status: res?.status, json: (await res?.json()) as Record<string, unknown> };
};

describe("room server", () => {
  test("claim, publish and read over HTTP", async () => {
    const store = createRoomStore({ chirp: DEFAULT_CHIRP_SPEC });
    expect((await call(store, "POST", { action: "claim", deviceId: "a" })).json.action).toBe(
      "create",
    );
    expect((await call(store, "POST", { action: "claim", deviceId: "b" })).json.action).toBe(
      "wait",
    );
    await call(store, "POST", {
      action: "publish",
      deviceId: "a",
      code: "ABC123",
      chirp: DEFAULT_CHIRP_SPEC,
    });
    expect((await call(store, "GET")).json).toMatchObject({ code: "ABC123" });
  });

  test("a Chirp the protocol rejects is a 400 and changes nothing", async () => {
    const store = createRoomStore({ chirp: DEFAULT_CHIRP_SPEC });
    const bad = { ...NEAR_ULTRASONIC_CHIRP_SPEC, f1Hz: NEAR_ULTRASONIC_CHIRP_SPEC.f0Hz };
    const res = await call(store, "POST", { action: "switch", deviceId: "a", chirp: bad });
    expect(res.status).toBe(400);
    expect(store.state().chirp).toEqual(DEFAULT_CHIRP_SPEC);
  });

  test("missing fields are 400, other paths are not handled", async () => {
    const store = createRoomStore({ chirp: DEFAULT_CHIRP_SPEC });
    expect((await call(store, "POST", { action: "claim" })).status).toBe(400);
    expect((await call(store, "POST", { action: "nope" })).status).toBe(400);
    const other = new Request("http://x/other");
    expect(handleRoom(other, new URL(other.url), store)).toBeNull();
  });

  test("the event stream sends the state now and after each change", async () => {
    const store = createRoomStore({ chirp: DEFAULT_CHIRP_SPEC });
    const ctl = new AbortController();
    const req = new Request("http://x/dev/room/events", { signal: ctl.signal });
    const res = (await handleRoom(req, new URL(req.url), store)) as Response;
    const reader = res?.body?.getReader() as ReadableStreamDefaultReader<Uint8Array>;
    const read = async () => new TextDecoder().decode((await reader.read()).value);
    expect(await read()).toContain('"code":null');
    store.claim("a");
    store.publish("a", "ABC123", DEFAULT_CHIRP_SPEC);
    const chunks = (await read()) + (await read());
    expect(chunks).toContain('"creator":"a"');
    expect(chunks).toContain('"code":"ABC123"');
    ctl.abort();
  });
});
