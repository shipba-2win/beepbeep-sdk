/**
 * Minimal in-process BeepBeep server for SDK tests. TEST-ONLY: it lives outside `src/`, is not
 * in the package exports and is not part of the build. It follows the protocol schemas and is not
 * a reference server: no persistence, no expiry, no resume, no Rounds.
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
  SESSION_CODE_ALPHABET,
  SESSION_CODE_LENGTH,
  type ServerMessage,
  type SessionCode,
} from "@beepbeep/protocol";
import type { Server, ServerWebSocket } from "bun";

interface Connection {
  peerId: PeerId | null;
  code: SessionCode | null;
}

interface Session {
  code: SessionCode;
  chirp: ChirpSpec;
  /** In join order. Members stay listed (as `disconnected`) after their socket drops. */
  members: Peer[];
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
  stop(): Promise<void>;
}

export function startFakeServer(): FakeServer {
  const sessions = new Map<SessionCode, Session>();
  const sockets = new Map<PeerId, ServerWebSocket<Connection>>();
  const received: ClientMessage[] = [];

  const send = (ws: ServerWebSocket<Connection>, message: ServerMessage) =>
    ws.send(encodeMessage(message));
  const fail = (ws: ServerWebSocket<Connection>, code: ErrorCode, message: string, to?: string) =>
    send(ws, { type: "error", code, message, ...(to ? { inReplyTo: to } : {}) });

  const broadcast = (session: Session) => {
    const state = { code: session.code, chirp: session.chirp, peers: session.members, round: null };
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
    broadcast(session);
  };

  const update = (session: Session, peerId: PeerId, patch: Partial<Peer>) => {
    session.members = session.members.map((m) => (m.id === peerId ? { ...m, ...patch } : m));
    broadcast(session);
  };

  const remove = (session: Session, peerId: PeerId) => {
    session.members = session.members.filter((m) => m.id !== peerId);
    broadcast(session);
  };

  const handle = (ws: ServerWebSocket<Connection>, message: ClientMessage) => {
    const { type } = message;
    if (message.type === "hello") {
      if (message.v !== PROTOCOL_VERSION) {
        return fail(ws, "unsupported-version", `Unsupported version ${message.v}`, type);
      }
      const peerId = `peer-${crypto.randomUUID()}`;
      ws.data.peerId = peerId;
      sockets.set(peerId, ws);
      return send(ws, {
        type: "welcome",
        peerId,
        resumeToken: crypto.randomUUID().replaceAll("-", ""),
        resumed: false,
      });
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
      return srv.upgrade(req, { data: { peerId: null, code: null } })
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
        const { peerId, code } = ws.data;
        if (!peerId) return;
        sockets.delete(peerId);
        const session = code ? sessions.get(code) : undefined;
        if (session) update(session, peerId, { status: "disconnected" });
      },
    },
  });

  return {
    url: `ws://127.0.0.1:${server.port}/ws`,
    received,
    sendRaw: (peerId, text) => sockets.get(peerId)?.send(text),
    dropConnection: (peerId) => sockets.get(peerId)?.close(),
    stop: () => server.stop(true),
  };
}
