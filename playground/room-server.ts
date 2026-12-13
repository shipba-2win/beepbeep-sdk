import { ChirpSpec } from "@beep-beep/sdk";
import type { RoomStore } from "./room-store";

const json = (body: unknown, status = 200): Response => Response.json(body, { status });

/**
 * `/dev/room` for the playground server (dev only, never published):
 *
 * - `GET /dev/room` the current room state.
 * - `POST /dev/room` `{ action: claim | publish | switch | gone | release, ... }`; answers with the new state (`claim` also says what to do).
 * - `GET /dev/room/events` Server-Sent Events: the state now and after every change.
 *
 * Returns null for any other path.
 */
export function handleRoom(
  req: Request,
  url: URL,
  store: RoomStore,
): Response | Promise<Response> | null {
  if (url.pathname === "/dev/room/events" && req.method === "GET") return events(req, store);
  if (url.pathname !== "/dev/room") return null;
  if (req.method === "GET") return json(store.state());
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
  return act(req, store);
}

const text = (v: unknown, max: number): string | null =>
  typeof v === "string" && v.length > 0 && v.length <= max ? v : null;

async function act(req: Request, store: RoomStore): Promise<Response> {
  const body: unknown = await req.json().catch(() => null);
  if (typeof body !== "object" || body === null)
    return json({ error: "expected a JSON object" }, 400);
  const b = body as Record<string, unknown>;
  const deviceId = text(b.deviceId, 64);
  const code = text(b.code, 16);
  const needsDevice = b.action === "claim" || b.action === "release" || b.action === "switch";
  if ((needsDevice || b.action === "publish") && !deviceId) {
    return json({ error: "deviceId is required" }, 400);
  }
  if ((b.action === "publish" || b.action === "gone") && !code) {
    return json({ error: "code is required" }, 400);
  }
  const needsChirp = b.action === "publish" || b.action === "switch";
  const chirp = needsChirp ? ChirpSpec.safeParse(b.chirp) : null;
  if (chirp && !chirp.success) {
    return json(
      { error: `invalid chirp: ${chirp.error.issues.map((i) => i.message).join("; ")}` },
      400,
    );
  }
  switch (b.action) {
    case "claim":
      return json(store.claim(deviceId as string));
    case "publish":
      return json(store.publish(deviceId as string, code as string, chirp?.data as ChirpSpec));
    case "switch":
      return json(store.switchChirp(deviceId as string, chirp?.data as ChirpSpec));
    case "gone":
      return json(store.gone(code as string));
    case "release":
      return json(store.release(deviceId as string));
    default:
      return json({ error: "unknown action" }, 400);
  }
}

/** Heartbeat comments keep proxies and Bun's idle timeout from closing a quiet stream. */
const HEARTBEAT_MS = 4_000;

function events(req: Request, store: RoomStore): Response {
  const encoder = new TextEncoder();
  let stop = () => {};
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (text: string) => {
        try {
          controller.enqueue(encoder.encode(text));
        } catch {
          stop();
        }
      };
      const unsubscribe = store.subscribe((s) => send(`data: ${JSON.stringify(s)}\n\n`));
      const timer = setInterval(() => send(": keep-alive\n\n"), HEARTBEAT_MS);
      stop = () => {
        clearInterval(timer);
        unsubscribe();
      };
      req.signal.addEventListener("abort", stop);
      send(`retry: 1000\ndata: ${JSON.stringify(store.state())}\n\n`);
    },
    cancel() {
      stop();
    },
  });
  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    },
  });
}
