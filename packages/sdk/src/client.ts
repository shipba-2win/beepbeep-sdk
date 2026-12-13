import {
  type ChirpSpec,
  type ClientMessageInput,
  type Peer,
  type PeerId,
  type PeerRole,
  PROTOCOL_VERSION,
  type RoundPhase,
  type RoundResult,
  type ServerMessage,
  type SessionCode,
  type SessionState,
} from "@beepbeep/protocol";
import { Emitter } from "./emitter";
import { Transport, type WebSocketConstructor } from "./transport";
import {
  type BeepBeepClient,
  type BeepBeepClientOptions,
  BeepBeepError,
  type BeepBeepSession,
  type ConnectionState,
  type CreateSessionOptions,
  type JoinSessionOptions,
  type SessionEvents,
} from "./types";

/** Unlocks audio from a user gesture. The real implementation lands with the AudioEngine. */
export interface AudioUnlocker {
  unlock(): Promise<{ sampleRate: number }>;
}

/** Replaceable parts of the client, mainly for tests. */
export interface BeepBeepClientDependencies {
  /** Defaults to the global `WebSocket`. */
  WebSocket?: WebSocketConstructor;
  /** Defaults to creating and resuming a Web Audio `AudioContext`. */
  audio?: AudioUnlocker;
}

const webAudioUnlocker: AudioUnlocker = {
  async unlock() {
    const g = globalThis as { AudioContext?: typeof AudioContext };
    if (!g.AudioContext) throw new BeepBeepError("internal", "Web Audio is not available");
    const ctx = new g.AudioContext();
    await ctx.resume();
    return { sampleRate: ctx.sampleRate };
  },
};

/**
 * Create the real client: a Session lifecycle over a WebSocket to a BeepBeep server.
 * Connects lazily on `create`/`join`. `measure` and `calibrate` are not implemented yet.
 */
export function createBeepBeepClient(
  options: BeepBeepClientOptions,
  deps: BeepBeepClientDependencies = {},
): BeepBeepClient {
  const WS = deps.WebSocket ?? (globalThis.WebSocket as WebSocketConstructor | undefined);
  if (!WS) throw new BeepBeepError("internal", "No WebSocket implementation available");
  const audio = deps.audio ?? webAudioUnlocker;
  const selfOffsetCm = options.selfOffsetCm ?? 0;
  let sampleRate: number | null = null;
  let current: RealSession | null = null;

  const open = async (request: ClientMessageInput, role: PeerRole): Promise<BeepBeepSession> => {
    if (current) await current.leave();
    const transport = await Transport.open(options.serverUrl, WS);
    try {
      const peerId = await handshake(transport);
      const session = new RealSession(transport, peerId, selfOffsetCm, () => {
        if (current === session) current = null;
      });
      await session.start(request);
      current = session;
      if (role === "peer" && sampleRate !== null) session.markReady(sampleRate);
      return session;
    } catch (err) {
      transport.close();
      throw err;
    }
  };

  return {
    async unlockAudio() {
      sampleRate = (await audio.unlock()).sampleRate;
      current?.markReady(sampleRate);
    },
    create({ name, chirp }: CreateSessionOptions) {
      return open({ type: "session.create", name, ...(chirp ? { chirp } : {}) }, "peer");
    },
    join(code: SessionCode, { name, role = "peer" }: JoinSessionOptions) {
      return open({ type: "session.join", code, name, role }, role);
    },
  };
}

/** Send `hello` and resolve with this connection's Peer id. */
function handshake(transport: Transport): Promise<PeerId> {
  return new Promise((resolve, reject) => {
    transport.listen({
      message(message) {
        if (message.type === "welcome") resolve(message.peerId);
        else if (message.type === "error") reject(new BeepBeepError(message.code, message.message));
      },
      invalid: reject,
      close: () => reject(new BeepBeepError("internal", "Connection closed during handshake")),
    });
    transport.send({ type: "hello", v: PROTOCOL_VERSION });
  });
}

class RealSession implements BeepBeepSession {
  private readonly events = new Emitter<SessionEvents>();
  private snapshot: SessionState | null = null;
  private pending: { resolve(): void; reject(err: BeepBeepError): void } | null = null;
  private selfOffset: number;
  connection: ConnectionState = "connected";

  constructor(
    private readonly transport: Transport,
    private readonly selfId: PeerId,
    selfOffsetCm: number,
    private readonly onClosed: () => void,
  ) {
    this.selfOffset = selfOffsetCm;
    transport.listen({
      message: (m) => this.handle(m),
      invalid: (err) => this.fail(err),
      close: () => this.handleClose(),
    });
  }

  /** Send the create/join request and resolve with the first `session.state`. */
  start(request: ClientMessageInput): Promise<void> {
    return new Promise((resolve, reject) => {
      this.pending = { resolve, reject };
      try {
        this.transport.send(request);
      } catch (err) {
        this.pending = null;
        reject(err);
      }
    });
  }

  get code(): SessionCode {
    return this.requireSnapshot().code;
  }

  get chirp(): ChirpSpec {
    return this.requireSnapshot().chirp;
  }

  get peers(): readonly Peer[] {
    return this.snapshot?.peers ?? [];
  }

  get self(): Peer {
    const me = this.peers.find((p) => p.id === this.selfId);
    if (!me) throw new BeepBeepError("internal", "This device is not in the Session");
    return me;
  }

  get roundPhase(): RoundPhase | "idle" {
    return this.snapshot?.round?.phase ?? "idle";
  }

  on<E extends keyof SessionEvents>(event: E, handler: (payload: SessionEvents[E]) => void) {
    return this.events.on(event, handler);
  }

  /** Tell the server this Peer can take part in Rounds. No-op for Observers and closed sessions. */
  markReady(sampleRate: number): void {
    if (this.connection !== "connected" || this.self.role !== "peer") return;
    this.transport.send({ type: "peer.ready", sampleRate, selfOffsetCm: this.selfOffset });
  }

  async measure(): Promise<RoundResult> {
    throw new BeepBeepError("internal", "measure() is not implemented yet");
  }

  async calibrate(): Promise<{ selfOffsetCm: number }> {
    throw new BeepBeepError("internal", "calibrate() is not implemented yet");
  }

  async leave(): Promise<void> {
    if (this.connection === "closed") return;
    if (this.transport.isOpen) this.transport.send({ type: "session.leave" });
    this.transport.close();
  }

  private requireSnapshot(): SessionState {
    if (!this.snapshot) throw new BeepBeepError("internal", "Session state not received yet");
    return this.snapshot;
  }

  private handle(message: ServerMessage): void {
    switch (message.type) {
      case "session.state": {
        const phase = this.roundPhase;
        this.snapshot = message.state;
        if (this.pending) {
          this.pending.resolve();
          this.pending = null;
          return;
        }
        this.events.emit("peers", message.state.peers);
        if (this.roundPhase !== phase) this.events.emit("roundPhase", this.roundPhase);
        return;
      }
      case "error":
        this.fail(new BeepBeepError(message.code, message.message));
        return;
      default:
        // Round messages are handled once measure() exists.
        return;
    }
  }

  /** Reject the pending create/join if there is one, otherwise surface an `error` event. */
  private fail(error: BeepBeepError): void {
    if (this.pending) {
      this.pending.reject(error);
      this.pending = null;
    } else {
      this.events.emit("error", error);
    }
  }

  private handleClose(): void {
    const wasConnected = this.connection === "connected";
    if (this.pending) {
      this.pending.reject(new BeepBeepError("internal", "Connection closed"));
      this.pending = null;
    }
    this.connection = "closed";
    this.onClosed();
    if (wasConnected) this.events.emit("state", "closed");
  }
}
