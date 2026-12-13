import { z } from "zod";

/** Wire protocol version, sent in `hello`. Bump on any breaking message change. */
export const PROTOCOL_VERSION = 1;

/** HTTP/WS endpoints exposed by the server. */
export const ENDPOINTS = {
  /** WebSocket endpoint for all protocol messages. */
  ws: "/ws",
  /** JSON health check, see {@link HealthResponse}. */
  health: "/health",
} as const;

// ---------------------------------------------------------------------------
// Identifiers
// ---------------------------------------------------------------------------

export const PeerId = z.string().min(1).max(64);
export type PeerId = z.infer<typeof PeerId>;

export const RoundId = z.string().min(1).max(64);
export type RoundId = z.infer<typeof RoundId>;

/** Characters used in Session codes: uppercase letters and digits without I, O, 0, 1. */
export const SESSION_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export const SESSION_CODE_LENGTH = 6;

/** 6-character join code for a Session, e.g. `K7PX2M`. */
export const SessionCode = z
  .string()
  .regex(/^[A-HJ-NP-Z2-9]{6}$/, "must be 6 characters from A-Z (no I/O) and 2-9");
export type SessionCode = z.infer<typeof SessionCode>;

/** Opaque token a Peer presents in `hello` to resume its seat after a reconnect. */
export const ResumeToken = z.string().min(16).max(256);
export type ResumeToken = z.infer<typeof ResumeToken>;

// ---------------------------------------------------------------------------
// Session members
// ---------------------------------------------------------------------------

/** `peer` emits and records Chirps; `observer` only receives events (monitoring). */
export const PeerRole = z.enum(["peer", "observer"]);
export type PeerRole = z.infer<typeof PeerRole>;

/**
 * - `connected`: in the Session, audio not yet unlocked.
 * - `ready`: sent `peer.ready`; takes part in Rounds.
 * - `disconnected`: socket dropped; seat held during the resume grace period.
 */
export const PeerStatus = z.enum(["connected", "ready", "disconnected"]);
export type PeerStatus = z.infer<typeof PeerStatus>;

export const Peer = z.object({
  id: PeerId,
  name: z.string().min(1).max(40),
  role: PeerRole,
  status: PeerStatus,
  /** Actual AudioContext sample rate, known once the Peer is ready. */
  sampleRate: z.number().positive().nullable(),
  /** Distance between this Peer's own speaker and microphone, in cm. */
  selfOffsetCm: z.number().min(0).max(200),
});
export type Peer = z.infer<typeof Peer>;

// ---------------------------------------------------------------------------
// Chirp
// ---------------------------------------------------------------------------

/** Shape of the Chirp every Peer in a Session plays. Fixed when the Session is created. */
export const ChirpSpec = z
  .object({
    /** Sweep start frequency in Hz. */
    f0Hz: z.number().min(100).max(23_000),
    /** Sweep end frequency in Hz (may be below f0Hz for a down-sweep). */
    f1Hz: z.number().min(100).max(23_000),
    /** Chirp length in ms. */
    durationMs: z.number().min(5).max(500),
    /** Raised-cosine fade in/out at each end, in ms. */
    fadeMs: z.number().min(0).max(100),
  })
  .refine((c) => c.f0Hz !== c.f1Hz, { message: "f0Hz and f1Hz must differ" })
  .refine((c) => c.fadeMs * 2 <= c.durationMs, { message: "fades must fit in durationMs" });
export type ChirpSpec = z.infer<typeof ChirpSpec>;

/** Audible, robust default from the BeepBeep paper. */
export const DEFAULT_CHIRP_SPEC: ChirpSpec = { f0Hz: 2000, f1Hz: 6000, durationMs: 50, fadeMs: 5 };

/**
 * Near-ultrasonic alternative: inaudible to most adults (children may hear it), and works on most
 * phones from 2020 on. Some laptop speakers and mics roll off above ~18 kHz, so keep
 * DEFAULT_CHIRP_SPEC as the fallback. It stays below 22.05 kHz, the limit at 44.1 kHz; the
 * 100 ms length makes up for weaker high-frequency output, and 10 ms fades avoid audible clicks.
 */
export const NEAR_ULTRASONIC_CHIRP_SPEC: ChirpSpec = {
  f0Hz: 17_500,
  f1Hz: 20_500,
  durationMs: 100,
  fadeMs: 10,
};

// ---------------------------------------------------------------------------
// Rounds
// ---------------------------------------------------------------------------

/** Normalized detection quality: 0 = indistinguishable from noise, 1 = perfect. */
export const Confidence = z.number().min(0).max(1);
export type Confidence = z.infer<typeof Confidence>;

/** Where one Emitter's Chirp was found in the recording Peer's own recording. */
export const Detection = z.object({
  emitterId: PeerId,
  /** Fractional sample index in the recording Peer's recording for this Round. */
  sampleIndex: z.number().min(0),
  confidence: Confidence,
});
export type Detection = z.infer<typeof Detection>;

/** All Detections one Peer produced for a Round. */
export const Report = z.object({
  peerId: PeerId,
  sampleRate: z.number().positive(),
  detections: z.array(Detection),
});
export type Report = z.infer<typeof Report>;

export const PairDistance = z.object({
  a: PeerId,
  b: PeerId,
  cm: z.number(),
  confidence: Confidence,
});
export type PairDistance = z.infer<typeof PairDistance>;

/**
 * Why the server left a pair out of a Round's `distances`.
 * - `low-confidence`: a Detection the pair needs (either Peer's of the other's Chirp, or either
 *   Peer's of its own) is below the server's Confidence threshold.
 * - `missing-detection`: a Detection the pair needs is absent from a Report.
 * - `inconsistent`: the server's own consistency check rejected the pair's distance as impossible.
 */
export const DropReason = z.enum(["low-confidence", "missing-detection", "inconsistent"]);
export type DropReason = z.infer<typeof DropReason>;

/** A pair of Peers the server left out of a Round's `distances` instead of aborting the Round. */
export const DroppedPair = z.object({
  a: PeerId,
  b: PeerId,
  reason: DropReason,
});
export type DroppedPair = z.infer<typeof DroppedPair>;

/** Where one Peer sits in a Round's Layout, in cm. */
export const Position = z.object({
  peerId: PeerId,
  x: z.number(),
  y: z.number(),
});
export type Position = z.infer<typeof Position>;

/** Phase of the Round currently running in a Session. */
export const RoundPhase = z.enum(["arming", "emitting", "collecting"]);
export type RoundPhase = z.infer<typeof RoundPhase>;

export const RoundResult = z.object({
  roundId: RoundId,
  /** Emitters in Slot order. */
  order: z.array(PeerId).min(2),
  /** Distance Matrix: one entry per unordered pair of Peers in `order`, minus `dropped` pairs. */
  distances: z.array(PairDistance),
  /**
   * Pairs the server left out of `distances` instead of aborting the Round. Absent (or empty)
   * when every pair is in `distances`, and always absent from servers that predate it.
   *
   * Rule: a pair is dropped when either Peer's Detection of the other's Chirp, or either Peer's
   * Detection of its own Chirp, is below the Confidence threshold or missing. The Round aborts
   * (`low-confidence` / `detection-count`) only when no pair remains. A Peer none of whose pairs
   * remain still appears in `order` and `reports`.
   */
  dropped: z.array(DroppedPair).optional(),
  /**
   * Layout: one Position per Peer that appears in at least one pair of `distances`, in `order`
   * order, or null when fewer than 3 Peers do (always the case with 2 Peers). Without `dropped`
   * pairs this is every Peer in `order`. A Peer none of whose pairs remain gets no Position.
   * Relative frame: the first positioned Peer (`order[0]` when nothing is dropped) at (0, 0), the
   * next on the +x axis, and the first Peer off that axis has y > 0. It says nothing about the
   * room's absolute orientation.
   */
  layout: z.array(Position).nullable(),
  /** Raw Reports the distances were computed from (for monitoring/debugging). */
  reports: z.array(Report),
  /** Server time the Round completed, ms since epoch. */
  completedAt: z.number().int(),
});
export type RoundResult = z.infer<typeof RoundResult>;

export const AbortReason = z.enum([
  /** A Detection fell below the Confidence threshold. */
  "low-confidence",
  /** A Report didn't contain exactly one Detection per Emitter. */
  "detection-count",
  /** Not every Peer confirmed recording in time. */
  "arming-timeout",
  /** Not every Peer sent its Report in time. */
  "collecting-timeout",
  /** A Peer disconnected or left during the Round. */
  "peer-dropped",
]);
export type AbortReason = z.infer<typeof AbortReason>;

export const RoundAborted = z.object({
  roundId: RoundId,
  reason: AbortReason,
  /** Peer that caused the abort, when attributable. */
  peerId: PeerId.nullable(),
});
export type RoundAborted = z.infer<typeof RoundAborted>;

// ---------------------------------------------------------------------------
// Errors and health
// ---------------------------------------------------------------------------

export const ErrorCode = z.enum([
  /** Message failed schema validation or wasn't JSON. */
  "invalid-message",
  /** `hello.v` isn't supported by this server. */
  "unsupported-version",
  /** First message wasn't `hello`. */
  "not-welcomed",
  /** No Session with that code (or it expired). */
  "session-not-found",
  /** Message needs a Session but the sender hasn't created/joined one. */
  "not-in-session",
  /** Already in a Session; leave first. */
  "already-in-session",
  /** Resume token unknown or grace period expired. */
  "resume-failed",
  /** No such Peer in this Session. */
  "peer-not-found",
  /** A Round is already running in this Session. */
  "busy",
  /** Fewer than 2 Ready Peers. */
  "not-enough-peers",
  /** Sender's role can't do this (e.g. Observer sending `round.*`). */
  "forbidden",
  "internal",
]);
export type ErrorCode = z.infer<typeof ErrorCode>;

/** WebSocket close codes the server uses beyond the standard ones. */
export const CLOSE_CODES = {
  /**
   * The seat's resume token was presented on another connection, which now holds the seat. The
   * closed connection must not resume: two holders of one token would replace each other forever.
   */
  seatResumedElsewhere: 4001,
} as const;

export const HealthResponse = z.object({
  status: z.literal("ok"),
  uptimeS: z.number().min(0),
  sessions: z.number().int().min(0),
  peers: z.number().int().min(0),
  protocolVersion: z.number().int(),
});
export type HealthResponse = z.infer<typeof HealthResponse>;
