/**
 * Minimal in-process BeepBeep server for SDK tests. TEST-ONLY: it lives outside `src/`, is not
 * in the package exports and is not part of the build. It follows the protocol schemas and is not
 * a reference server: no persistence, no session expiry, no real Rounds.
 *
 * Resume: a dropped Peer's seat is held for `graceMs` (set by the test, the real value is the
 * server repo's choice). `hello {resumeToken}` inside that window restores the seat; afterwards
 * it answers `resume-failed`. Rounds: only what reconnect tests need (see "Rounds (minimal)").
 */
import {
  type ChirpSpec,
  type ClientMessage,
  DEFAULT_CHIRP_SPEC,
  type ErrorCode,
  encodeMessage,
  type Peer,
  type PeerId,
  PROTOCOL_VERSION,
  parseClientMessage,
  type ResumeToken,
  type RoundId,
  SESSION_CODE_ALPHABET,
  SESSION_CODE_LENGTH,
  type ServerMessage,
  type SessionCode,
} from "@beepbeep/protocol";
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
  /** The running Round, if any. See "Rounds (minimal)". */
  round: { roundId: RoundId; participants: PeerId[] } | null;
}

export interface FakeServerOptions {
  /** How long a dropped Peer's seat is held, in ms. Default 5000. */
  graceMs?: number;
}

export interface FakeServer {
  /** WebSocket URL to give `createBeepBeepClient`. */
  readonly url: string;
  /** Every well-formed client message received, in order. */
  readonly received: readonly ClientMessage[];
  /** Send raw text to a connected Peer, bypassing validation. */
  sendRaw(peerId: PeerId, text: string): void;
  /** Close a Peer's socket from the server side, as a network drop would. */
  dropConnection(peerId: PeerId): void;
  /** While false, new connections are refused (as if the network were down). Default true. */
  acceptConnections: boolean;
  /** `Date.now()` of every connection attempt, accepted or refused. */
  readonly connectionTimes: readonly number[];
  stop(): Promise<void>;
}

export function startFakeServer({ graceMs = 5000 }: FakeServerOptions = {}): FakeServer {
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
      ? { roundId: session.round.roundId, phase: "emitting" as const }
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
      old.close();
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

  // --- Rounds (minimal) -------------------------------------------------------------------------
  // Just enough for reconnect tests: `round.request` starts a Round that never finishes on its
  // own, and a participant's drop aborts it with `peer-dropped`. Full Rounds are issue #14.

  const startRound = (ws: ServerWebSocket<Connection>, session: Session, peerId: PeerId) => {
    const me = session.members.find((m) => m.id === peerId);
    if (me?.role !== "peer")
      return fail(ws, "forbidden", "Observers can't request Rounds", "round.request");
    if (session.round) return fail(ws, "busy", "A Round is already running", "round.request");
    const ready = session.members.filter((m) => m.status === "ready");
    if (ready.length < 2)
      return fail(ws, "not-enough-peers", "Need 2 ready Peers", "round.request");
    session.round = {
      roundId: `round-${crypto.randomUUID()}`,
      participants: ready.map((m) => m.id),
    };
    broadcast(session);
  };

  const abortRoundOnDrop = (session: Session, peerId: PeerId) => {
    const round = session.round;
    if (!round?.participants.includes(peerId)) return;
    session.round = null;
    for (const m of session.members) {
      const ws = sockets.get(m.id);
      if (ws && m.id !== peerId && m.status !== "disconnected") {
        send(ws, { type: "round.aborted", roundId: round.roundId, reason: "peer-dropped", peerId });
      }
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
        return startRound(ws, session, peerId);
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
    dropConnection: (peerId) => sockets.get(peerId)?.close(),
    get acceptConnections() {
      return control.acceptConnections;
    },
    set acceptConnections(value) {
      control.acceptConnections = value;
    },
    connectionTimes,
    stop: () => {
      for (const seat of seats.values()) if (seat.graceTimer) clearTimeout(seat.graceTimer);
      return server.stop(true);
    },
  };
}
