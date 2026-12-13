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
} from "@beepbeep/protocol";

/** State of the client's connection to the server. */
export type ConnectionState = "connecting" | "connected" | "reconnecting" | "closed";

export interface BeepBeepClientOptions {
  /** WebSocket URL of the server, e.g. `wss://beepbeep.example.com/ws`. */
  serverUrl: string;
  /** Distance between this device's speaker and microphone in cm. Default 0. */
  selfOffsetCm?: number;
  /** Speed of sound in m/s. Default 343 (about 20 °C). */
  speedOfSound?: number;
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
  /** Connection to the server changed. */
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
   * Run a Round with `peerId` placed `knownDistanceCm` away, derive this device's Self-offset
   * from it, and use it for all later Rounds.
   */
  calibrate(peerId: PeerId, knownDistanceCm: number): Promise<{ selfOffsetCm: number }>;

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
