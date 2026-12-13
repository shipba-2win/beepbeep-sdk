import type { ChirpSpec } from "@beep-beep/sdk";
import type { ClaimResult, RoomState } from "./room-store";

/** The page's side of the room: what it can do to its own Session. */
export interface RoomDeps {
  deviceId: string;
  /** Code of the Session this page is live in, or null. */
  currentCode(): string | null;
  /** Create a Session with `chirp` (leaving the current one) and resolve with its code. */
  create(chirp: ChirpSpec): Promise<string>;
  /** Join `code` (leaving the current one). Rejects with an error whose `code` is `session-not-found` when gone. */
  join(code: string): Promise<void>;
  log(label: string, payload: unknown): void;
  /** The room's Chirp changed, so the settings form can show it. */
  onState?(state: RoomState): void;
  fetch?: typeof fetch;
  /** Opens the change feed. Default: `EventSource` on `/dev/room/events`. */
  openFeed?(onState: (state: RoomState) => void): () => void;
  /** Re-check interval in ms (retries, dead Sessions). Default 2000. */
  recheckMs?: number;
}

/**
 * Keeps this page in the room's Session: joins the published code, creates the Session when the
 * room has none (one device at a time, decided by the playground server), and moves to the new
 * Session when someone switches the Chirp. Idempotent: every pass looks at the latest state.
 */
export function createRoomFollower(deps: RoomDeps) {
  const doFetch = deps.fetch ?? fetch.bind(globalThis);
  let latest: RoomState | null = null;
  let following = false;
  let running = false;
  let again = false;
  let closeFeed: (() => void) | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;

  const post = async <T>(body: Record<string, unknown>): Promise<T> => {
    const res = await doFetch("/dev/room", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const json = (await res.json()) as T & { error?: string };
    if (!res.ok) throw new Error(json.error ?? `room answered ${res.status}`);
    return json;
  };

  const accept = (state: RoomState): void => {
    latest = state;
    deps.onState?.(state);
    void pump();
  };

  async function step(state: RoomState): Promise<void> {
    if (state.code) {
      if (deps.currentCode() === state.code) return;
      try {
        deps.log("room: joining", { code: state.code, chirp: state.chirp });
        await deps.join(state.code);
      } catch (err) {
        if ((err as { code?: string }).code === "session-not-found") {
          deps.log("room: session is gone, recreating", state.code);
          accept(await post<RoomState>({ action: "gone", code: state.code }));
        } else deps.log("room: join failed", err);
      }
      return;
    }
    const claim = await post<ClaimResult>({ action: "claim", deviceId: deps.deviceId });
    if (claim.action === "join") return accept(claim.state);
    if (claim.action === "wait") return;
    try {
      deps.log("room: creating the session", claim.state.chirp);
      const code = await deps.create(claim.state.chirp);
      accept(
        await post<RoomState>({
          action: "publish",
          deviceId: deps.deviceId,
          code,
          chirp: claim.state.chirp,
        }),
      );
    } catch (err) {
      deps.log("room: create failed", err);
      await post({ action: "release", deviceId: deps.deviceId }).catch(() => {});
    }
  }

  async function pump(): Promise<void> {
    if (!following) return;
    if (running) {
      again = true;
      return;
    }
    running = true;
    try {
      do {
        again = false;
        if (latest) await step(latest);
      } while (again && following);
    } catch (err) {
      deps.log("room: error", err);
    } finally {
      running = false;
    }
  }

  const openFeed =
    deps.openFeed ??
    ((onState: (state: RoomState) => void) => {
      const source = new EventSource("/dev/room/events");
      source.onmessage = (e) => onState(JSON.parse(e.data) as RoomState);
      return () => source.close();
    });

  return {
    get following(): boolean {
      return following;
    },
    /** Start following the room (the feed sends the state right away). */
    start(): void {
      if (following) return;
      following = true;
      closeFeed = openFeed(accept);
      timer = setInterval(() => void pump(), deps.recheckMs ?? 2000);
    },
    stop(): void {
      following = false;
      closeFeed?.();
      closeFeed = null;
      if (timer) clearInterval(timer);
      timer = null;
    },
    /** Make the room use `chirp`: this device creates the new Session, everyone moves to it. */
    async switchChirp(chirp: ChirpSpec): Promise<void> {
      accept(await post<RoomState>({ action: "switch", deviceId: deps.deviceId, chirp }));
    },
    /** A Session made by hand becomes the room's. */
    async publish(code: string, chirp: ChirpSpec): Promise<void> {
      await post({ action: "publish", deviceId: deps.deviceId, code, chirp });
    },
    /** Run a pass now, e.g. after this page's Session ended. */
    recheck(): void {
      void pump();
    },
  };
}
