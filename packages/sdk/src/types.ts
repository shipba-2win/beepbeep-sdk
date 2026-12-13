import type { DetectOptions } from "@beep-beep/dsp";
import type {
  ChirpSpec,
  ErrorCode,
  Peer,
  PeerId,
  PeerRole,
  RoundAborted,
  RoundPhase,
  RoundResult,
  SessionCode,
} from "@beep-beep/protocol";
import type { MeasureOptions, RepeatedMeasureResult } from "./repeat";

/** State of the client's connection to the server. */
export type ConnectionState = "connecting" | "connected" | "reconnecting" | "closed";

/**
 * How the client reconnects after the connection drops. The wait before attempt `n` is
 * `initialDelayMs * factor^(n-1)`, capped at `maxDelayMs`. The client never assumes how long the
 * server holds a seat: it keeps trying until the server refuses to resume or `maxAttempts` run out.
 */
export interface ReconnectOptions {
  /** Attempts per drop before giving up and closing. Default 10. 0 turns reconnecting off. */
  maxAttempts?: number;
  /** Wait before the first attempt, in ms. Default 500. */
  initialDelayMs?: number;
  /** Upper bound for the wait between attempts, in ms. Default 5000. */
  maxDelayMs?: number;
  /** Multiplier applied to the wait after each failed attempt. Default 2. */
  factor?: number;
}

export interface BeepBeepClientOptions {
  /** WebSocket URL of the server, e.g. `wss://beepbeep.example.com/ws`. */
  serverUrl: string;
  /** Distance between this device's speaker and microphone in cm. Default 0. */
  selfOffsetCm?: number;
  /** Speed of sound in m/s. Default 343 (about 20 °C). */
  speedOfSound?: number;
  /** Reconnect and resume after a drop. `false` closes the session on the first drop. */
  reconnect?: false | ReconnectOptions;
  /**
   * Chirp detection settings, merged over the client's defaults. The default `minSeparation` is
   * half a Slot (an echo of one Chirp can't be taken for the next); setting it here replaces that.
   */
  detection?: Partial<DetectOptions>;
}

export interface CreateSessionOptions {
  /** Display name for this device. */
  name: string;
  /** Chirp every Peer in the Session will use. Defaults to the server's default. */
  chirp?: ChirpSpec;
}

export interface JoinSessionOptions {
  name: string;
  /** `observer` receives every event but never plays or records. Default `peer`. */
  role?: PeerRole;
}

/** Events emitted by a {@link BeepBeepSession}, with their payloads. */
export interface SessionEvents {
  /** The member list changed (join, leave, ready, disconnect). */
  peers: readonly Peer[];
  /**
   * Connection to the server changed. After a drop: `reconnecting`, then `connected` once the seat
   * is resumed, or `closed` (after an `error` event) if it can't be.
   */
  state: ConnectionState;
  /** A Round started, moved phase, or finished (`idle`). */
  roundPhase: RoundPhase | "idle";
  /** A Round completed; sent to every member, whoever requested it. */
  round: RoundResult;
  /** A Round was aborted; sent to every member. */
  aborted: RoundAborted;
  /** A server or client error not tied to a pending call. */
  error: BeepBeepError;
}

export type SessionEventName = keyof SessionEvents;

export interface BeepBeepSession {
  /** Join code to share with other devices. */
  readonly code: SessionCode;
  /** This device as a member of the Session. */
  readonly self: Peer;
  /** All members (including self), in join order. */
  readonly peers: readonly Peer[];
  /** The Session's Chirp Spec. */
  readonly chirp: ChirpSpec;
  readonly connection: ConnectionState;
  readonly roundPhase: RoundPhase | "idle";

  /** Subscribe to an event. Returns an unsubscribe function. */
  on<E extends SessionEventName>(
    event: E,
    handler: (payload: SessionEvents[E]) => void,
  ): () => void;

  /**
   * Run a Round now and resolve with its Distance Matrix.
   * Rejects with {@link RoundAbortedError} if the Round aborts, or {@link BeepBeepError}
   * (`busy`, `not-enough-peers`, `forbidden`, ...) if it can't start.
   */
  measure(): Promise<RoundResult>;
  /**
   * Run `options.repeats` Rounds (default 1) back to back and combine them by median, rejecting
   * pairs whose Rounds disagree. Aborted Rounds are skipped within the retry budget; once it is
   * spent this rejects with the last {@link RoundAbortedError}.
   */
  measure(options: MeasureOptions): Promise<RepeatedMeasureResult>;

  /**
   * Run a Round with `peerId` placed `knownDistanceCm` away, derive this device's Self-offset
   * from it, and use it for all later Rounds. With `options.repeats` the Self-offset is solved
   * from the combined distance; it rejects if the Rounds don't agree on this pair.
   */
  calibrate(
    peerId: PeerId,
    knownDistanceCm: number,
    options?: CalibrateOptions,
  ): Promise<{ selfOffsetCm: number }>;

  /** Leave the Session and close the connection. */
  leave(): Promise<void>;
}

export interface BeepBeepClient {
  /**
   * Unlock audio playback and microphone capture. Must be called from a user gesture
   * (click/tap handler) before this device can take part in Rounds.
   */
  unlockAudio(): Promise<void>;
  /** Create a new Session and join it as a Peer. */
  create(options: CreateSessionOptions): Promise<BeepBeepSession>;
  /** Join an existing Session by code. */
  join(code: SessionCode, options: JoinSessionOptions): Promise<BeepBeepSession>;
}

/** Error with a machine-readable code, from the server or the client. */
export class BeepBeepError extends Error {
  override readonly name: string = "BeepBeepError";
  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
  }
}

/** Largest Self-offset `calibrate()` accepts by default, in cm (a laptop's speaker-to-mic span). */
export const DEFAULT_MAX_SELF_OFFSET_CM = 40;

export interface CalibrateOptions extends MeasureOptions {
  /**
   * Reject a solved Self-offset above this, in cm, instead of storing it. Default
   * {@link DEFAULT_MAX_SELF_OFFSET_CM}. Offsets below 0 are always rejected.
   */
  maxSelfOffsetCm?: number;
}

/**
 * `calibrate()` solved a Self-offset no device can have, so the measurement it came from was
 * wrong (devices moved, the known distance was off, or a Chirp was misdetected). Nothing was
 * stored or announced.
 */
export class CalibrationError extends BeepBeepError {
  override readonly name = "CalibrationError";
  constructor(
    /** The Self-offset the measurement implied, in cm. */
    readonly solvedCm: number,
    /** The distance measured during calibration, in cm (with the previous Self-offsets). */
    readonly measuredCm: number,
    readonly knownDistanceCm: number,
    readonly maxSelfOffsetCm: number,
  ) {
    super(
      "internal",
      `Calibration rejected: measured ${measuredCm.toFixed(1)} cm for a known ${knownDistanceCm} cm, which needs a Self-offset of ${solvedCm.toFixed(1)} cm (allowed 0-${maxSelfOffsetCm}). Check that the devices are ${knownDistanceCm} cm apart and still, then try again.`,
    );
  }
}

/** A Round was aborted; `reason` says why. */
export class RoundAbortedError extends Error {
  override readonly name = "RoundAbortedError";
  readonly roundId: string;
  readonly reason: RoundAborted["reason"];
  readonly peerId: PeerId | null;
  constructor(aborted: RoundAborted) {
    super(
      `Round ${aborted.roundId} aborted: ${aborted.reason}${aborted.peerId ? ` (${aborted.peerId})` : ""}`,
    );
    this.roundId = aborted.roundId;
    this.reason = aborted.reason;
    this.peerId = aborted.peerId;
  }
}
