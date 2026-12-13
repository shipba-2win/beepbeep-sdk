import { z } from "zod";
import {
  ChirpSpec,
  Detection,
  ErrorCode,
  Peer,
  PeerId,
  PeerRole,
  ResumeToken,
  RoundAborted,
  RoundId,
  RoundPhase,
  RoundResult,
  SessionCode,
} from "./domain";

/** Snapshot of a Session, broadcast to all members on every change. */
export const SessionState = z.object({
  code: SessionCode,
  chirp: ChirpSpec,
  /** Peers and Observers, in join order. */
  peers: z.array(Peer),
  /** The running Round, or null when idle. */
  round: z.object({ roundId: RoundId, phase: RoundPhase }).nullable(),
});
export type SessionState = z.infer<typeof SessionState>;

const msg = <T extends string, S extends z.ZodRawShape>(type: T, shape: S) =>
  z.object({ type: z.literal(type), ...shape });

// ---------------------------------------------------------------------------
// Client -> server
// ---------------------------------------------------------------------------

/** First message on every connection. Include `resumeToken` to resume a seat after a drop. */
export const HelloMessage = msg("hello", {
  v: z.number().int(),
  resumeToken: ResumeToken.optional(),
});

export const SessionCreateMessage = msg("session.create", {
  name: Peer.shape.name,
  /** Defaults to the server's Chirp Spec. */
  chirp: ChirpSpec.optional(),
});

export const SessionJoinMessage = msg("session.join", {
  code: SessionCode,
  name: Peer.shape.name,
  role: PeerRole.default("peer"),
});

/** Audio is unlocked; the Peer can now take part in Rounds. May be re-sent to update values. */
export const PeerReadyMessage = msg("peer.ready", {
  sampleRate: z.number().positive(),
  selfOffsetCm: Peer.shape.selfOffsetCm,
});

/**
 * Ask the server to run a Round now.
 *
 * `peers` limits the Round to a subset of the Session's Ready Peers (the requester need not be
 * in it); absent means every Ready Peer. The server answers `not-enough-peers` when the subset
 * has fewer than 2 distinct Peers or lists a Peer that isn't Ready, and `peer-not-found` when it
 * lists an id that isn't a Peer of this Session (unknown, or an Observer). `round.start.order`
 * and `round.result.order` then contain exactly the distinct listed Peers.
 */
export const RoundRequestMessage = msg("round.request", { peers: z.array(PeerId).optional() });

/** The Peer has started recording for this Round. */
export const RoundArmedMessage = msg("round.armed", { roundId: RoundId });

/** The Peer's Detections for this Round, in its own recording's samples. */
export const RoundReportMessage = msg("round.report", {
  roundId: RoundId,
  sampleRate: z.number().positive(),
  detections: z.array(Detection),
});

export const SessionLeaveMessage = msg("session.leave", {});

export const PingMessage = msg("ping", { t: z.number().optional() });

export const ClientMessage = z.discriminatedUnion("type", [
  HelloMessage,
  SessionCreateMessage,
  SessionJoinMessage,
  PeerReadyMessage,
  RoundRequestMessage,
  RoundArmedMessage,
  RoundReportMessage,
  SessionLeaveMessage,
  PingMessage,
]);
export type ClientMessage = z.infer<typeof ClientMessage>;

// ---------------------------------------------------------------------------
// Server -> client
// ---------------------------------------------------------------------------

/** Reply to `hello`. `resumed` is true when a seat (and its Session) was restored. */
export const WelcomeMessage = msg("welcome", {
  peerId: PeerId,
  resumeToken: ResumeToken,
  resumed: z.boolean(),
});

export const SessionStateMessage = msg("session.state", { state: SessionState });

/** Start recording now; the Round will emit in `order`, one Slot of `slotMs` each. */
export const RoundStartMessage = msg("round.start", {
  roundId: RoundId,
  order: z.array(PeerId).min(2),
  slotMs: z.number().positive(),
});

/** Sent only to the Emitter of the current Slot: play your Chirp now. */
export const RoundEmitMessage = msg("round.emit", { roundId: RoundId });

/** Stop recording, run detection, and send `round.report`. */
export const RoundStopMessage = msg("round.stop", { roundId: RoundId });

export const RoundResultMessage = msg("round.result", { result: RoundResult });

export const RoundAbortedMessage = msg("round.aborted", RoundAborted.shape);

export const ErrorMessage = msg("error", {
  code: ErrorCode,
  message: z.string(),
  /** `type` of the client message that caused the error, when known. */
  inReplyTo: z.string().optional(),
});

export const PongMessage = msg("pong", { t: z.number().optional() });

export const ServerMessage = z.discriminatedUnion("type", [
  WelcomeMessage,
  SessionStateMessage,
  RoundStartMessage,
  RoundEmitMessage,
  RoundStopMessage,
  RoundResultMessage,
  RoundAbortedMessage,
  ErrorMessage,
  PongMessage,
]);
export type ServerMessage = z.infer<typeof ServerMessage>;

/** Narrow a message union to one `type`, e.g. `MessageOf<ServerMessage, "round.result">`. */
export type MessageOf<M extends { type: string }, T extends M["type"]> = Extract<M, { type: T }>;

/** Input type of a client message (defaults such as `role` may be omitted). */
export type ClientMessageInput = z.input<typeof ClientMessage>;

// ---------------------------------------------------------------------------
// Encoding
// ---------------------------------------------------------------------------

export type ParseResult<M> = { ok: true; message: M } | { ok: false; error: string };

function parseWith<M>(schema: z.ZodType<M>, raw: unknown): ParseResult<M> {
  let data: unknown = raw;
  if (typeof raw === "string") {
    try {
      data = JSON.parse(raw);
    } catch {
      return { ok: false, error: "message is not valid JSON" };
    }
  }
  const parsed = schema.safeParse(data);
  return parsed.success
    ? { ok: true, message: parsed.data }
    : { ok: false, error: z.prettifyError(parsed.error) };
}

/** Validate a client message from a JSON string or an already-parsed value. */
export const parseClientMessage = (raw: unknown): ParseResult<ClientMessage> =>
  parseWith(ClientMessage, raw);

/** Validate a server message from a JSON string or an already-parsed value. */
export const parseServerMessage = (raw: unknown): ParseResult<ServerMessage> =>
  parseWith(ServerMessage, raw);

/** Serialize a message for the wire. */
export const encodeMessage = (message: ClientMessageInput | ServerMessage): string =>
  JSON.stringify(message);
