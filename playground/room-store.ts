import type { ChirpSpec } from "@beep-beep/sdk";

/**
 * The playground's "current room": the Session code every open page should be in, and the Chirp
 * it uses. Pure state, no I/O, so it is unit-tested; `room-server.ts` serves it over HTTP.
 *
 * A Chirp is fixed per Session (ADR 0002), so changing the Chirp means a new Session: `switchChirp`
 * clears the code and hands the creating job to the device that asked for the change.
 */
export interface RoomState {
  /** Bumped on every change. Pages that reconnect after a playground restart see it go back down. */
  rev: number;
  /** Session code to be in, or null while nobody has created (or re-created) it yet. */
  code: string | null;
  /** The Chirp of the room's Session, or of the Session being created while `code` is null. */
  chirp: ChirpSpec;
  /** Device that is creating the Session right now, if any. */
  creator: string | null;
}

/** What a device should do about a room without a Session. */
export type ClaimResult =
  | { action: "join"; state: RoomState }
  | { action: "create"; state: RoomState }
  | { action: "wait"; state: RoomState };

export interface RoomStoreOptions {
  chirp: ChirpSpec;
  /** A creator that doesn't publish within this many ms loses its claim. Default 10 000. */
  claimTtlMs?: number;
  /** Clock in ms. Default `Date.now`. */
  now?: () => number;
}

export interface RoomStore {
  state(): RoomState;
  /**
   * Ask to create the Session. Exactly one device at a time is told `create`; the others are told
   * to `wait` (or to `join`, once a code is published). Asking again while holding the claim
   * returns `create` again, and an expired claim can be taken over.
   */
  claim(deviceId: string): ClaimResult;
  /** The creator announces its new Session. Sets the room's code and Chirp and ends the claim. */
  publish(deviceId: string, code: string, chirp: ChirpSpec): RoomState;
  /**
   * Change the Chirp: the room has no Session until `deviceId` creates one with the new Chirp and
   * publishes it. No-op (returns the state) when the Chirp is the same and a Session exists.
   */
  switchChirp(deviceId: string, chirp: ChirpSpec): RoomState;
  /** A device found `code` gone (server restarted, everyone left). Clears it if still current. */
  gone(code: string): RoomState;
  /** The creator gave up (its create failed). Frees the claim. */
  release(deviceId: string): RoomState;
  /** Call `listener` with the new state after every change. Returns an unsubscribe function. */
  subscribe(listener: (state: RoomState) => void): () => void;
}

export function sameChirp(a: ChirpSpec, b: ChirpSpec): boolean {
  return (
    a.f0Hz === b.f0Hz && a.f1Hz === b.f1Hz && a.durationMs === b.durationMs && a.fadeMs === b.fadeMs
  );
}

export function createRoomStore(options: RoomStoreOptions): RoomStore {
  const ttl = options.claimTtlMs ?? 10_000;
  const now = options.now ?? Date.now;
  let rev = 0;
  let code: string | null = null;
  let chirp = options.chirp;
  let creator: { id: string; expiresAt: number } | null = null;
  const listeners = new Set<(state: RoomState) => void>();

  const activeCreator = (): string | null => {
    if (creator && creator.expiresAt <= now()) creator = null;
    return creator?.id ?? null;
  };
  const state = (): RoomState => ({ rev, code, chirp, creator: activeCreator() });
  const changed = (): RoomState => {
    rev++;
    const next = state();
    for (const listener of listeners) listener(next);
    return next;
  };
  const take = (deviceId: string): void => {
    creator = { id: deviceId, expiresAt: now() + ttl };
  };

  return {
    state,
    claim(deviceId) {
      if (code !== null) return { action: "join", state: state() };
      const holder = activeCreator();
      if (holder !== null && holder !== deviceId) return { action: "wait", state: state() };
      const wasHolder = holder === deviceId;
      take(deviceId);
      // Taking the claim is visible to everyone (they stop trying to claim), so it is a change.
      return { action: "create", state: wasHolder ? state() : changed() };
    },
    publish(deviceId, newCode, newChirp) {
      if (creator?.id === deviceId) creator = null;
      code = newCode;
      chirp = newChirp;
      return changed();
    },
    switchChirp(deviceId, newChirp) {
      if (code !== null && sameChirp(chirp, newChirp)) return state();
      code = null;
      chirp = newChirp;
      take(deviceId);
      return changed();
    },
    gone(goneCode) {
      if (code !== goneCode) return state();
      code = null;
      creator = null;
      return changed();
    },
    release(deviceId) {
      if (activeCreator() !== deviceId) return state();
      creator = null;
      return changed();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
