/**
 * Minimal in-process BeepBeep server for SDK tests. TEST-ONLY: it lives outside `src/`, is not
 * in the package exports and is not part of the build. It follows the protocol schemas and is not
 * a reference server: no persistence, no session expiry, no real Rounds.
 *
 * Resume: a dropped Peer's seat is held for `graceMs` (set by the test, the real value is the
 * server repo's choice). `hello {resumeToken}` inside that window restores the seat; afterwards
 * it answers `resume-failed`. Rounds: a scripted run with just enough abort logic to exercise
 * `round.aborted`, `busy` and `not-enough-peers` (see "Rounds"); the real rules belong to the
 * server repo. Rounds run over every Ready Peer or the `peers` subset of `round.request`, and a
 * pair with a weak or missing Detection is dropped from the result (`dropped`) instead of
 * aborting the Round, which aborts only when no pair remains.
 */
import { computeDistanceMatrix, layout } from "@beep-beep/dsp";
import {
  type AbortReason,
  type ChirpSpec,
  CLOSE_CODES,
  type ClientMessage,
  DEFAULT_CHIRP_SPEC,
  type Detection,
  type DroppedPair,
  type ErrorCode,
  encodeMessage,
  type Peer,
  type PeerId,
  PROTOCOL_VERSION,
  parseClientMessage,
  type Report,
  type ResumeToken,
  type RoundId,
  type RoundPhase,
  SESSION_CODE_ALPHABET,
  SESSION_CODE_LENGTH,
  type ServerMessage,
  type SessionCode,
} from "@beep-beep/protocol";
import type { Server, ServerWebSocket } from "bun";

interface Connection {
  peerId: PeerId | null;
  code: SessionCode | null;
  /** Replaced by a resumed connection; its close must not count as a drop. */
  superseded: boolean;
}

/** A Peer's claim on its seat while its socket is away. */
interface Seat {
  peerId: PeerId;
  code: SessionCode;
  /** Set while the socket is down and the grace period runs. */
  graceTimer: ReturnType<typeof setTimeout> | null;
}

interface Session {
  code: SessionCode;
  chirp: ChirpSpec;
  /** In join order. Members stay listed (as `disconnected`) after their socket drops. */
  members: Peer[];
  /** The running Round, if any. See "Rounds". */
  round: Round | null;
}

interface Round {
  roundId: RoundId;
  /** Emitters in Slot order. */
  participants: PeerId[];
  phase: RoundPhase;
  armed: Set<PeerId>;
  reports: Map<PeerId, Report>;
  timers: Set<ReturnType<typeof setTimeout>>;
}

export interface FakeServerOptions {
  /** How long a dropped Peer's seat is held, in ms. Default 5000. */
  graceMs?: number;
  /** Length of each Slot, in ms. Default 150. */
  slotMs?: number;
  /** How long Peers get to confirm recording, in ms. Default 2000. */
  armTimeoutMs?: number;
  /** How long Peers get to send their Report after `round.stop`, in ms. Default 2000. */
  collectTimeoutMs?: number;
  /** A Report with a Detection below this Confidence aborts the Round. Default 0.5. */
  minConfidence?: number;
}

export interface FakeServer {
  /** WebSocket URL to give `createBeepBeepClient`. */
  readonly url: string;
  /** Every well-formed client message received, in order. */
  readonly received: readonly ClientMessage[];
  /** Send raw text to a connected Peer, bypassing validation. */
  sendRaw(peerId: PeerId, text: string): void;
  /** The current resume token of a Peer's seat, as its client holds it. */
  resumeTokenOf(peerId: PeerId): ResumeToken | undefined;
  /** Close a Peer's socket from the server side, as a network drop would. */
  dropConnection(peerId: PeerId): void;
  /** While false, new connections are refused (as if the network were down). Default true. */
  acceptConnections: boolean;
  /** `Date.now()` of every connection attempt, accepted or refused. */
  readonly connectionTimes: readonly number[];
  stop(): Promise<void>;
}

export function startFakeServer({
  graceMs = 5000,
  slotMs = 150,
  armTimeoutMs = 2000,
  collectTimeoutMs = 2000,
  minConfidence = 0.5,
}: FakeServerOptions = {}): FakeServer {
  const sessions = new Map<SessionCode, Session>();
  const sockets = new Map<PeerId, ServerWebSocket<Connection>>();
  const seats = new Map<ResumeToken, Seat>();
  const received: ClientMessage[] = [];
  const connectionTimes: number[] = [];
  const control = { acceptConnections: true };

  const send = (ws: ServerWebSocket<Connection>, message: ServerMessage) =>
    ws.send(encodeMessage(message));
  const fail = (ws: ServerWebSocket<Connection>, code: ErrorCode, message: string, to?: string) =>
    send(ws, { type: "error", code, message, ...(to ? { inReplyTo: to } : {}) });

  const broadcast = (session: Session) => {
    const round = session.round
      ? { roundId: session.round.roundId, phase: session.round.phase }
      : null;
    const state = { code: session.code, chirp: session.chirp, peers: session.members, round };
    for (const m of session.members) {
      const ws = sockets.get(m.id);
      if (ws && m.status !== "disconnected") send(ws, { type: "session.state", state });
    }
  };

  const newCode = (): SessionCode => {
    let code: string;
    do {
      code = Array.from(
        { length: SESSION_CODE_LENGTH },
        () => SESSION_CODE_ALPHABET[Math.floor(Math.random() * SESSION_CODE_ALPHABET.length)],
      ).join("");
    } while (sessions.has(code));
    return code;
  };

  const enter = (
    ws: ServerWebSocket<Connection>,
    session: Session,
    name: string,
    role: Peer["role"],
  ) => {
    const peerId = ws.data.peerId as PeerId;
    session.members.push({
      id: peerId,
      name,
      role,
      status: "connected",
      sampleRate: null,
      selfOffsetCm: 0,
    });
    ws.data.code = session.code;
    for (const seat of seats.values()) if (seat.peerId === peerId) seat.code = session.code;
    broadcast(session);
  };

  const update = (session: Session, peerId: PeerId, patch: Partial<Peer>) => {
    session.members = session.members.map((m) => (m.id === peerId ? { ...m, ...patch } : m));
    broadcast(session);
  };

  const remove = (session: Session, peerId: PeerId) => {
    session.members = session.members.filter((m) => m.id !== peerId);
    for (const [token, seat] of seats) if (seat.peerId === peerId) seats.delete(token);
    broadcast(session);
  };

  const newToken = (): ResumeToken => crypto.randomUUID().replaceAll("-", "");

  // --- Resume ---------------------------------------------------------------------------------

  /** Give the seat's token to a new socket, or answer `resume-failed`. */
  const resume = (ws: ServerWebSocket<Connection>, token: ResumeToken) => {
    const seat = seats.get(token);
    const session = seat ? sessions.get(seat.code) : undefined;
    const member = session?.members.find((m) => m.id === seat?.peerId);
    if (!seat || !session || !member) {
      return fail(ws, "resume-failed", "Unknown or expired resume token", "hello");
    }
    if (seat.graceTimer) clearTimeout(seat.graceTimer);
    seat.graceTimer = null;
    const old = sockets.get(seat.peerId);
    if (old) {
      old.data.superseded = true;
      old.close(CLOSE_CODES.seatResumedElsewhere, "session resumed on another connection");
    }
    seats.delete(token);
    const resumeToken = newToken();
    seats.set(resumeToken, seat);
    ws.data.peerId = seat.peerId;
    ws.data.code = seat.code;
    sockets.set(seat.peerId, ws);
    send(ws, { type: "welcome", peerId: seat.peerId, resumeToken, resumed: true });
    update(session, seat.peerId, { status: member.sampleRate === null ? "connected" : "ready" });
  };

  /** The socket of a Peer in a Session went away: hold its seat, abort its Round. */
  const dropSeat = (session: Session, peerId: PeerId) => {
    const seat = [...seats.values()].find((s) => s.peerId === peerId);
    abortRoundOnDrop(session, peerId);
    update(session, peerId, { status: "disconnected" });
    if (!seat) return;
    seat.graceTimer = setTimeout(() => {
      for (const [token, s] of seats) if (s === seat) seats.delete(token);
      remove(session, peerId);
    }, graceMs);
  };

  // --- Rounds -----------------------------------------------------------------------------------
  // request -> start (arming) -> emit one Slot at a time -> stop (collecting) -> result. Aborts:
  // a participant dropping, an arming or collecting timeout, a malformed Report, or no pair left
  // after dropping pairs with a low-Confidence or missing Detection.

  const later = (round: Round, ms: number, fn: () => void) => {
    const timer = setTimeout(() => {
      round.timers.delete(timer);
      fn();
    }, ms);
    round.timers.add(timer);
  };

  const sendTo = (session: Session, ids: readonly PeerId[], message: ServerMessage) => {
    for (const id of ids) {
      const ws = sockets.get(id);
      const member = session.members.find((m) => m.id === id);
      if (ws && member?.status !== "disconnected") send(ws, message);
    }
  };

  const startRound = (
    ws: ServerWebSocket<Connection>,
    session: Session,
    peerId: PeerId,
    subset?: readonly PeerId[],
  ) => {
    const me = session.members.find((m) => m.id === peerId);
    if (me?.role !== "peer")
      return fail(ws, "forbidden", "Observers can't request Rounds", "round.request");
    if (session.round) return fail(ws, "busy", "A Round is already running", "round.request");
    let ready = session.members.filter((m) => m.status === "ready");
    if (subset) {
      const wanted = new Set(subset);
      for (const id of wanted) {
        const member = session.members.find((m) => m.id === id);
        if (member?.role !== "peer") {
          return fail(ws, "peer-not-found", `No peer ${id} in this Session`, "round.request");
        }
      }
      ready = ready.filter((m) => wanted.has(m.id));
      if (ready.length < wanted.size) {
        return fail(ws, "not-enough-peers", "A listed Peer isn't ready", "round.request");
      }
    }
    if (ready.length < 2)
      return fail(ws, "not-enough-peers", "Need 2 ready Peers", "round.request");
    const round: Round = {
      roundId: `round-${crypto.randomUUID()}`,
      participants: ready.map((m) => m.id),
      phase: "arming",
      armed: new Set(),
      reports: new Map(),
      timers: new Set(),
    };
    session.round = round;
    broadcast(session);
    sendTo(session, round.participants, {
      type: "round.start",
      roundId: round.roundId,
      order: round.participants,
      slotMs,
    });
    later(round, armTimeoutMs, () => {
      const missing = round.participants.find((id) => !round.armed.has(id)) ?? null;
      abortRound(session, "arming-timeout", missing);
    });
  };

  /** Everyone is recording: play one Slot per Peer in Order, then ask for the Reports. */
  const emitRound = (session: Session, round: Round) => {
    for (const t of round.timers) clearTimeout(t);
    round.timers.clear();
    round.phase = "emitting";
    broadcast(session);
    round.participants.forEach((id, i) => {
      later(round, i * slotMs, () => {
        sendTo(session, [id], { type: "round.emit", roundId: round.roundId });
      });
    });
    later(round, round.participants.length * slotMs, () => {
      round.phase = "collecting";
      broadcast(session);
      sendTo(session, round.participants, { type: "round.stop", roundId: round.roundId });
      later(round, collectTimeoutMs, () => {
        const missing = round.participants.find((id) => !round.reports.has(id)) ?? null;
        abortRound(session, "collecting-timeout", missing);
      });
    });
  };

  const finishRound = (session: Session, round: Round) => {
    const { participants } = round;
    const reports: Report[] = [];
    for (const id of participants) {
      const report = round.reports.get(id) as Report;
      const emitters = report.detections.map((d) => d.emitterId);
      if (
        new Set(emitters).size !== emitters.length ||
        emitters.some((e) => !participants.includes(e))
      ) {
        return abortRound(session, "detection-count", id);
      }
      reports.push(report);
    }
    // A missing Detection counts as absent (Confidence 0 below) rather than aborting the Round.
    const padded = reports.map((r) => ({
      ...r,
      detections: participants.map(
        (e): Detection =>
          r.detections.find((d) => d.emitterId === e) ?? {
            emitterId: e,
            sampleIndex: 0,
            confidence: 0,
          },
      ),
    }));
    const selfOffsetsCm = Object.fromEntries(
      participants.map((id) => [id, session.members.find((m) => m.id === id)?.selfOffsetCm ?? 0]),
    );
    const matrix = computeDistanceMatrix({ order: participants, reports: padded, selfOffsetsCm });
    if (!matrix.ok) return abortRound(session, "detection-count", null);

    // A pair needs four Detections: each Peer's of the other's Chirp and of its own.
    const status = (peer: PeerId, emitter: PeerId) => {
      const found = reports
        .find((r) => r.peerId === peer)
        ?.detections.find((d) => d.emitterId === emitter);
      return found === undefined ? "missing" : found.confidence < minConfidence ? "low" : "ok";
    };
    const dropped: DroppedPair[] = [];
    const distances = matrix.value.filter(({ a, b }) => {
      const found = [status(a, b), status(b, a), status(a, a), status(b, b)];
      if (found.every((f) => f === "ok")) return true;
      dropped.push({
        a,
        b,
        reason: found.includes("missing") ? "missing-detection" : "low-confidence",
      });
      return false;
    });
    if (distances.length === 0) {
      const culprit = participants.find((p) => participants.some((e) => status(p, e) !== "ok"));
      const missing = dropped.some((d) => d.reason === "missing-detection");
      return abortRound(session, missing ? "detection-count" : "low-confidence", culprit ?? null);
    }
    for (const t of round.timers) clearTimeout(t);
    session.round = null;
    const connected = participants.filter((id) => distances.some((d) => d.a === id || d.b === id));
    const result = {
      roundId: round.roundId,
      order: participants,
      distances,
      ...(dropped.length > 0 ? { dropped } : {}),
      layout: layout(connected, distances),
      reports,
      completedAt: Date.now(),
    };
    sendTo(
      session,
      session.members.map((m) => m.id),
      { type: "round.result", result },
    );
    broadcast(session);
  };

  /** End the running Round and tell every connected member, except `skip` (a dropped Peer). */
  const abortRound = (
    session: Session,
    reason: AbortReason,
    peerId: PeerId | null,
    skip?: PeerId,
  ) => {
    const round = session.round;
    if (!round) return;
    for (const t of round.timers) clearTimeout(t);
    session.round = null;
    sendTo(
      session,
      session.members.map((m) => m.id).filter((id) => id !== skip),
      { type: "round.aborted", roundId: round.roundId, reason, peerId },
    );
    broadcast(session);
  };

  const abortRoundOnDrop = (session: Session, peerId: PeerId) => {
    if (session.round?.participants.includes(peerId)) {
      abortRound(session, "peer-dropped", peerId, peerId);
    }
  };

  const handle = (ws: ServerWebSocket<Connection>, message: ClientMessage) => {
    const { type } = message;
    if (message.type === "hello") {
      if (message.v !== PROTOCOL_VERSION) {
        return fail(ws, "unsupported-version", `Unsupported version ${message.v}`, type);
      }
      if (message.resumeToken) return resume(ws, message.resumeToken);
      const peerId = `peer-${crypto.randomUUID()}`;
      ws.data.peerId = peerId;
      sockets.set(peerId, ws);
      const resumeToken = newToken();
      seats.set(resumeToken, { peerId, code: "", graceTimer: null });
      return send(ws, { type: "welcome", peerId, resumeToken, resumed: false });
    }
    if (!ws.data.peerId) return fail(ws, "not-welcomed", "Send hello first", type);
    const peerId = ws.data.peerId;
    const session = ws.data.code ? sessions.get(ws.data.code) : undefined;

    switch (message.type) {
      case "ping":
        return send(ws, { type: "pong", ...(message.t === undefined ? {} : { t: message.t }) });
      case "session.create": {
        if (session) return fail(ws, "already-in-session", "Leave first", type);
        const created: Session = {
          code: newCode(),
          chirp: message.chirp ?? DEFAULT_CHIRP_SPEC,
          members: [],
          round: null,
        };
        sessions.set(created.code, created);
        return enter(ws, created, message.name, "peer");
      }
      case "session.join": {
        if (session) return fail(ws, "already-in-session", "Leave first", type);
        const target = sessions.get(message.code);
        if (!target) return fail(ws, "session-not-found", `No session ${message.code}`, type);
        return enter(ws, target, message.name, message.role);
      }
      case "peer.ready": {
        if (!session) return fail(ws, "not-in-session", "Join a session first", type);
        const me = session.members.find((m) => m.id === peerId);
        if (me?.role !== "peer") return fail(ws, "forbidden", "Observers can't be ready", type);
        return update(session, peerId, {
          status: "ready",
          sampleRate: message.sampleRate,
          selfOffsetCm: message.selfOffsetCm,
        });
      }
      case "round.request": {
        if (!session) return fail(ws, "not-in-session", "Join a session first", type);
        return startRound(ws, session, peerId, message.peers);
      }
      case "round.armed": {
        const round = session?.round;
        if (!session || !round || round.roundId !== message.roundId) return;
        if (round.phase !== "arming" || !round.participants.includes(peerId)) return;
        round.armed.add(peerId);
        if (round.armed.size === round.participants.length) emitRound(session, round);
        return;
      }
      case "round.report": {
        const round = session?.round;
        if (!session || !round || round.roundId !== message.roundId) return;
        if (round.phase !== "collecting" || !round.participants.includes(peerId)) return;
        round.reports.set(peerId, {
          peerId,
          sampleRate: message.sampleRate,
          detections: message.detections,
        });
        if (round.reports.size === round.participants.length) finishRound(session, round);
        return;
      }
      case "session.leave": {
        if (!session) return fail(ws, "not-in-session", "Join a session first", type);
        ws.data.code = null;
        return remove(session, peerId);
      }
      default:
        return fail(ws, "internal", `The fake server doesn't handle ${type}`, type);
    }
  };

  const server: Server<Connection> = Bun.serve<Connection>({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req, srv) {
      connectionTimes.push(Date.now());
      if (!control.acceptConnections) return new Response("unavailable", { status: 503 });
      return srv.upgrade(req, { data: { peerId: null, code: null, superseded: false } })
        ? undefined
        : new Response("expected a WebSocket upgrade", { status: 426 });
    },
    websocket: {
      message(ws, raw) {
        const parsed = parseClientMessage(typeof raw === "string" ? raw : raw.toString());
        if (!parsed.ok) {
          fail(ws, "invalid-message", parsed.error);
          return;
        }
        received.push(parsed.message);
        handle(ws, parsed.message);
      },
      close(ws) {
        const { peerId, code, superseded } = ws.data;
        if (!peerId || superseded) return;
        sockets.delete(peerId);
        const session = code ? sessions.get(code) : undefined;
        if (session) dropSeat(session, peerId);
      },
    },
  });

  return {
    url: `ws://127.0.0.1:${server.port}/ws`,
    received,
    sendRaw: (peerId, text) => sockets.get(peerId)?.send(text),
    resumeTokenOf: (peerId) => {
      for (const [token, seat] of seats) if (seat.peerId === peerId) return token;
      return undefined;
    },
    dropConnection: (peerId) => sockets.get(peerId)?.close(),
    get acceptConnections() {
      return control.acceptConnections;
    },
    set acceptConnections(value) {
      control.acceptConnections = value;
    },
    connectionTimes,
    stop: () => {
      for (const session of sessions.values()) {
        for (const t of session.round?.timers ?? []) clearTimeout(t);
      }
      for (const seat of seats.values()) if (seat.graceTimer) clearTimeout(seat.graceTimer);
      return server.stop(true);
    },
  };
}
