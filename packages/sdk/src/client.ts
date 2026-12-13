import { type DetectOptions, detectChirps, generateChirp } from "@beep-beep/dsp";
import {
  type ChirpSpec,
  CLOSE_CODES,
  type ClientMessageInput,
  type MessageOf,
  type Peer,
  type PeerId,
  type PeerRole,
  PROTOCOL_VERSION,
  type ResumeToken,
  type RoundId,
  type RoundPhase,
  type RoundResult,
  type ServerMessage,
  type SessionCode,
  type SessionState,
} from "@beep-beep/protocol";
import { type AudioEngine, normalizeRecording } from "./audio";
import { Emitter } from "./emitter";
import type { Discontinuity } from "./mic-timeline";
import { applyPairBias, type PairBiasTable, pairBiasKey } from "./pair-bias";
import { type ReconnectPolicy, reconnectDelayMs, resolveReconnect } from "./reconnect";
import { type MeasureOptions, measureRepeated, type RepeatedMeasureResult } from "./repeat";
import { Transport, type WebSocketConstructor } from "./transport";
import {
  type BeepBeepClient,
  type BeepBeepClientOptions,
  BeepBeepError,
  type BeepBeepSession,
  type CalibrateOptions,
  CalibrationError,
  type ConnectionState,
  type CreateSessionOptions,
  DEFAULT_MAX_SELF_OFFSET_CM,
  type JoinSessionOptions,
  type PairBiasCalibrateOptions,
  RoundAbortedError,
  type SelfOffsetCalibrateOptions,
  type SessionEvents,
} from "./types";
import { webAudioEngine } from "./web-audio-engine";

/** Longest `measure({ repeats })` waits for the Session to go idle between Rounds. */
const IDLE_TIMEOUT_MS = 2000;

/** How long `calibrate()` waits for the server to confirm the new Self-offset. */
const ANNOUNCE_TIMEOUT_MS = 3000;

type Welcome = MessageOf<ServerMessage, "welcome">;

/** Replaceable parts of the client, mainly for tests. */
export interface BeepBeepClientDependencies {
  /** Defaults to the global `WebSocket`. */
  WebSocket?: WebSocketConstructor;
  /** Defaults to {@link webAudioEngine}. */
  audio?: AudioEngine;
}

/**
 * Create the real client: a Session lifecycle over a WebSocket to a BeepBeep server.
 * Connects lazily on `create`/`join`.
 */
export function createBeepBeepClient(
  options: BeepBeepClientOptions,
  deps: BeepBeepClientDependencies = {},
): BeepBeepClient {
  const WS = deps.WebSocket ?? (globalThis.WebSocket as WebSocketConstructor | undefined);
  if (!WS) throw new BeepBeepError("internal", "No WebSocket implementation available");
  const audio = deps.audio ?? webAudioEngine;
  const selfOffsetCm = options.selfOffsetCm ?? 0;
  const reconnect = resolveReconnect(options.reconnect);
  // Shared by every Session of this client, and updated by `calibrate({ mode: "pair-bias" })`.
  const pairBias: PairBiasTable = { ...options.pairBiasCm };
  for (const [key, cm] of Object.entries(pairBias)) {
    if (!Number.isFinite(cm)) {
      throw new BeepBeepError("invalid-message", `pairBiasCm["${key}"] must be a finite number`);
    }
  }
  let sampleRate: number | null = null;
  let current: RealSession | null = null;

  const open = async (request: ClientMessageInput, role: PeerRole): Promise<BeepBeepSession> => {
    if (current) await current.leave();
    const transport = await Transport.open(options.serverUrl, WS);
    try {
      const welcome = await handshake(transport);
      const session = new RealSession({
        transport,
        welcome,
        selfOffsetCm,
        pairBias,
        speedOfSound: options.speedOfSound,
        detection: options.detection,
        audio,
        reconnect,
        connect: () => Transport.open(options.serverUrl, WS),
        onClosed: () => {
          if (current === session) current = null;
        },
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

/** Send `hello` and resolve with the server's `welcome`. */
function handshake(transport: Transport): Promise<Welcome> {
  return new Promise((resolve, reject) => {
    transport.listen({
      message(message) {
        if (message.type === "welcome") resolve(message);
        else if (message.type === "error") reject(new BeepBeepError(message.code, message.message));
      },
      invalid: reject,
      close: () => reject(new BeepBeepError("internal", "Connection closed during handshake")),
    });
    transport.send({ type: "hello", v: PROTOCOL_VERSION });
  });
}

/** Outcome of one attempt to resume a seat on a fresh connection. */
type ResumeOutcome =
  | { kind: "resumed"; welcome: Welcome }
  /** The server answered and refused (or resumed something else); retrying won't help. */
  | { kind: "refused"; error: BeepBeepError }
  /** The connection failed before the server answered; worth another attempt. */
  | { kind: "lost" };

/** Send `hello {resumeToken}` and wait for the server's verdict. */
function resumeHandshake(transport: Transport, token: ResumeToken): Promise<ResumeOutcome> {
  return new Promise((resolve) => {
    transport.listen({
      message(message) {
        if (message.type === "welcome") resolve({ kind: "resumed", welcome: message });
        else if (message.type === "error") {
          resolve({ kind: "refused", error: new BeepBeepError(message.code, message.message) });
        }
      },
      invalid: (error) => resolve({ kind: "refused", error }),
      close: () => resolve({ kind: "lost" }),
    });
    try {
      transport.send({ type: "hello", v: PROTOCOL_VERSION, resumeToken: token });
    } catch {
      resolve({ kind: "lost" });
    }
  });
}

interface RealSessionInit {
  transport: Transport;
  welcome: Welcome;
  selfOffsetCm: number;
  /** Mutable table shared with the client that created the Session. */
  pairBias: PairBiasTable;
  speedOfSound: number | undefined;
  detection: Partial<DetectOptions> | undefined;
  audio: AudioEngine;
  /** null when reconnecting is off. */
  reconnect: ReconnectPolicy | null;
  /** Open a new connection to the same server. */
  connect(): Promise<Transport>;
  onClosed(): void;
}

class RealSession implements BeepBeepSession {
  private readonly events = new Emitter<SessionEvents>();
  private snapshot: SessionState | null = null;
  private pending: { resolve(): void; reject(err: BeepBeepError): void } | null = null;
  private measuring: { resolve(r: RoundResult): void; reject(err: Error): void } | null = null;
  private selfOffset: number;
  private sampleRate: number | null = null;
  /** The Round this Peer is recording for, if any. */
  private active: {
    roundId: RoundId;
    order: readonly PeerId[];
    slotMs: number;
    recording: boolean;
  } | null = null;
  private transport: Transport;
  private resumeToken: ResumeToken;
  private readonly selfId: PeerId;
  private leaving = false;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  /** Connection being set up by a reconnect attempt, so `leave()` can abort it. */
  private attempt: Transport | null = null;
  /** Sample rate to announce once the connection is back, if audio unlocked while it was down. */
  private deferredReady: number | null = null;
  connection: ConnectionState = "connected";

  constructor(private readonly init: RealSessionInit) {
    this.selfOffset = init.selfOffsetCm;
    this.selfId = init.welcome.peerId;
    this.resumeToken = init.welcome.resumeToken;
    this.transport = init.transport;
    this.listenTo(init.transport);
  }

  private listenTo(transport: Transport): void {
    transport.listen({
      message: (m) => this.handle(m),
      invalid: (err) => this.fail(err),
      close: (code) => this.handleClose(code),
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
    this.sampleRate = sampleRate;
    if (this.connection === "reconnecting") {
      this.deferredReady = sampleRate;
      return;
    }
    if (this.connection !== "connected" || this.self.role !== "peer") return;
    this.transport.send({ type: "peer.ready", sampleRate, selfOffsetCm: this.selfOffset });
  }

  pairBiasCm(): Record<string, number> {
    return { ...this.init.pairBias };
  }

  /**
   * Asks the server for a Round (over `options.peers` if given) and waits for its outcome. While
   * the Round runs, this device records, plays its Chirp in its Slot and reports its Detections
   * (see `handleRound`).
   */
  measure(): Promise<RoundResult>;
  measure(options: MeasureOptions): Promise<RepeatedMeasureResult>;
  measure(options?: MeasureOptions): Promise<RoundResult | RepeatedMeasureResult> {
    if (options === undefined) return this.measureOnce();
    return measureRepeated(options, {
      runRound: () => this.measureOnce(options.peers),
      idle: () => this.idle(),
    });
  }

  /** Resolve once the Session shows no Round running, or after a short wait. */
  private idle(): Promise<void> {
    if (this.roundPhase === "idle" || this.connection !== "connected") return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        stop();
        resolve();
      };
      const stop = this.events.on("roundPhase", (phase) => {
        if (phase === "idle") done();
      });
      const timer = setTimeout(done, IDLE_TIMEOUT_MS);
    });
  }

  private measureOnce(peers?: readonly PeerId[]): Promise<RoundResult> {
    if (this.connection !== "connected") {
      return Promise.reject(new BeepBeepError("internal", `Not connected (${this.connection})`));
    }
    if (this.measuring) {
      return Promise.reject(new BeepBeepError("busy", "A measurement is already running"));
    }
    return new Promise((resolve, reject) => {
      this.measuring = { resolve, reject };
      try {
        this.transport.send(
          peers === undefined
            ? { type: "round.request" }
            : { type: "round.request", peers: [...peers] },
        );
      } catch (err) {
        this.measuring = null;
        reject(err);
      }
    });
  }

  /**
   * Run Rounds over this Peer and `peerId` only, `knownDistanceCm` apart, and solve from them
   * either this Peer's Self-offset (default; kept for this client and re-announced with
   * `peer.ready` so the server applies it to all later Pair Distances) or, with
   * `mode: "pair-bias"`, the signed correction of this pair (kept in this client only).
   */
  calibrate(
    peerId: PeerId,
    knownDistanceCm: number,
    options: PairBiasCalibrateOptions,
  ): Promise<{ pairBiasCm: number }>;
  calibrate(
    peerId: PeerId,
    knownDistanceCm: number,
    options?: SelfOffsetCalibrateOptions,
  ): Promise<{ selfOffsetCm: number }>;
  async calibrate(
    peerId: PeerId,
    knownDistanceCm: number,
    options: CalibrateOptions = {},
  ): Promise<{ selfOffsetCm: number } | { pairBiasCm: number }> {
    if (this.self.role !== "peer") {
      throw new BeepBeepError("forbidden", "Observers can't calibrate");
    }
    if (peerId === this.selfId) {
      throw new BeepBeepError("peer-not-found", "Calibrate against another Peer, not this one");
    }
    const other = this.peers.find((p) => p.id === peerId);
    if (!other) throw new BeepBeepError("peer-not-found", `No other peer ${peerId}`);
    if (!Number.isFinite(knownDistanceCm) || knownDistanceCm <= 0) {
      throw new BeepBeepError("invalid-message", "knownDistanceCm must be a positive number");
    }
    const mode = options.mode ?? "self-offset";
    const sampleRate = this.sampleRate;
    if (mode === "self-offset" && sampleRate === null) {
      throw new BeepBeepError("internal", "Call unlockAudio() before calibrating");
    }
    // Only the two devices take part, so a device that can't hear one of them can't break this.
    const result = await this.measure({ ...options, peers: [this.selfId, peerId] });
    const pair = result.pairs.find(
      (p) => (p.a === this.selfId && p.b === peerId) || (p.a === peerId && p.b === this.selfId),
    );
    if (!pair || pair.cm === null) {
      throw new BeepBeepError(
        "internal",
        `Could not solve the ${mode === "pair-bias" ? "pair bias" : "Self-offset"}: the Rounds disagree (${pair?.agreeing ?? 0} of ${pair?.rounds ?? 0} agree)`,
      );
    }
    // The result already includes the bias this pair had; take it out to get the raw distance.
    const key = pairBiasKey(this.selfId, peerId);
    const previousBias = this.init.pairBias[key] ?? 0;
    if (mode === "pair-bias") {
      const pairBiasCm = knownDistanceCm - (pair.cm - previousBias);
      this.init.pairBias[key] = pairBiasCm;
      return { pairBiasCm };
    }
    // The server's distance used the Self-offset announced before the Rounds. D moves by half of
    // any change in this Peer's offset, so reaching the known distance needs twice the error.
    const measuredCm = pair.cm - previousBias;
    const solved = { value: this.self.selfOffsetCm + 2 * (knownDistanceCm - measuredCm) };
    const max = options.maxSelfOffsetCm ?? DEFAULT_MAX_SELF_OFFSET_CM;
    if (!(solved.value >= 0 && solved.value <= max)) {
      // A real Self-offset is the speaker-to-mic distance of one device: a few cm on a phone,
      // up to ~30 cm on a laptop. Anything else means the measurement was off (devices moved,
      // wrong known distance, a misdetection), so don't store or announce it.
      throw new CalibrationError(solved.value, measuredCm, knownDistanceCm, max);
    }
    this.selfOffset = solved.value;
    this.markReady(sampleRate as number);
    await this.announced(solved.value);
    return { selfOffsetCm: this.selfOffset };
  }

  /** Resolve once the server's Session state shows this Peer's Self-offset, so later Rounds use it. */
  private announced(selfOffsetCm: number): Promise<void> {
    const confirmed = () =>
      this.snapshot?.peers.some((p) => p.id === this.selfId && p.selfOffsetCm === selfOffsetCm);
    if (confirmed() || this.connection !== "connected") return Promise.resolve();
    return new Promise((resolve, reject) => {
      const stop = this.events.on("peers", () => {
        if (!confirmed()) return;
        clearTimeout(timer);
        stop();
        resolve();
      });
      const timer = setTimeout(() => {
        stop();
        reject(new BeepBeepError("internal", "The server did not confirm the Self-offset"));
      }, ANNOUNCE_TIMEOUT_MS);
    });
  }

  async leave(): Promise<void> {
    if (this.connection === "closed") return;
    this.leaving = true;
    if (this.connection === "reconnecting") {
      this.finish();
      return;
    }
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
      case "round.start":
      case "round.emit":
      case "round.stop":
        this.handleRound(message);
        return;
      case "round.result": {
        this.endActiveRound();
        const result = applyPairBias(message.result, this.init.pairBias);
        this.events.emit("round", result);
        this.measuring?.resolve(result);
        this.measuring = null;
        return;
      }
      case "round.aborted": {
        this.endActiveRound();
        this.events.emit("aborted", message);
        this.measuring?.reject(new RoundAbortedError(message));
        this.measuring = null;
        return;
      }
      case "error": {
        const error = new BeepBeepError(message.code, message.message);
        if (message.inReplyTo === "round.request" && this.measuring) {
          this.measuring.reject(error);
          this.measuring = null;
        } else this.fail(error);
        return;
      }
      default:
        return;
    }
  }

  /** React to the server's Round script: arm, play the Chirp in our Slot, detect and report. */
  private handleRound(
    message: MessageOf<ServerMessage, "round.start" | "round.emit" | "round.stop">,
  ): void {
    const { audio } = this.init;
    const run = (step: Promise<void>) =>
      step.catch((err: unknown) => {
        this.endActiveRound();
        this.events.emit(
          "error",
          err instanceof BeepBeepError
            ? err
            : new BeepBeepError("internal", `Audio failed during the Round: ${String(err)}`),
        );
      });
    if (message.type === "round.start") {
      if (this.self.role !== "peer" || this.sampleRate === null) return;
      this.endActiveRound();
      const round = {
        roundId: message.roundId,
        order: message.order,
        slotMs: message.slotMs,
        recording: false,
      };
      this.active = round;
      run(
        audio.startRecording().then(() => {
          round.recording = true;
          if (this.active === round) {
            this.transport.send({ type: "round.armed", roundId: round.roundId });
          } else void audio.stopRecording().catch(() => {});
        }),
      );
      return;
    }
    const round = this.active;
    if (!round || round.roundId !== message.roundId) return;
    if (message.type === "round.emit") {
      run(audio.playChirp(this.chirp));
      return;
    }
    run(this.report(round));
  }

  /** Stop recording, find one Chirp per Emitter and send the Report. */
  private async report(round: {
    roundId: RoundId;
    order: readonly PeerId[];
    slotMs: number;
  }): Promise<void> {
    const recorded = normalizeRecording(
      await this.init.audio.stopRecording(),
      this.sampleRate as number,
    );
    if (this.active?.roundId !== round.roundId) return;
    this.active = null;
    // Detection and the Report use the recording's own rate, which can differ from the context's.
    const { samples: recording, sampleRate } = recorded;
    const template = generateChirp(this.chirp, sampleRate);
    // Slots are time-ordered, so the i-th Chirp heard is the i-th Emitter's.
    // Chirps are a Slot apart, so anything within half a Slot of a stronger peak is its echo.
    const minSeparation = Math.max(template.length, Math.floor((round.slotMs / 2000) * sampleRate));
    const hits = detectChirps(recording, template, round.order.length, {
      minSeparation,
      ...this.init.detection,
    });
    const detections = hits.flatMap((hit, i) => {
      const emitterId = round.order[i];
      return emitterId === undefined
        ? []
        : [{ emitterId, sampleIndex: hit.sampleIndex, confidence: hit.confidence }];
    });
    // Samples lost or repeated between the first and last Chirp corrupt the Interval, so those
    // Detections can't be trusted: zero Confidence makes the server abort the Round, naming us.
    const broken = discontinuitiesBetweenChirps(
      recorded.discontinuities,
      detections.map((d) => d.sampleIndex),
    );
    if (broken.length > 0) {
      this.transport.send({
        type: "round.report",
        roundId: round.roundId,
        sampleRate,
        detections: detections.map((d) => ({ ...d, confidence: 0 })),
      });
      this.events.emit(
        "error",
        new BeepBeepError("internal", describeDiscontinuities(broken, sampleRate)),
      );
      return;
    }
    this.transport.send({ type: "round.report", roundId: round.roundId, sampleRate, detections });
  }

  /** Forget the Round in progress and release the microphone. */
  private endActiveRound(): void {
    const round = this.active;
    this.active = null;
    if (round?.recording) void this.init.audio.stopRecording().catch(() => {});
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

  /** The active connection closed. Reconnect if allowed, otherwise the session is over. */
  private handleClose(code?: number): void {
    if (this.pending) {
      this.pending.reject(new BeepBeepError("internal", "Connection closed"));
      this.pending = null;
    }
    this.rejectMeasure();
    this.endActiveRound();
    if (code === CLOSE_CODES.seatResumedElsewhere && !this.leaving) {
      // Another connection holds this seat now; resuming would take it back and start a loop.
      this.giveUp(
        new BeepBeepError("resume-failed", "This seat was resumed on another connection"),
      );
      return;
    }
    const policy = this.init.reconnect;
    if (this.leaving || !policy || this.connection !== "connected") {
      this.finish();
      return;
    }
    this.setConnection("reconnecting");
    this.scheduleAttempt(1, policy);
  }

  private rejectMeasure(): void {
    this.measuring?.reject(new BeepBeepError("internal", "Connection lost during the Round"));
    this.measuring = null;
  }

  private scheduleAttempt(n: number, policy: ReconnectPolicy): void {
    this.retryTimer = setTimeout(
      () => {
        this.retryTimer = null;
        void this.tryResume(n, policy);
      },
      reconnectDelayMs(n, policy),
    );
  }

  /** One reconnect attempt: open a connection, send `hello {resumeToken}`, apply the verdict. */
  private async tryResume(n: number, policy: ReconnectPolicy): Promise<void> {
    const outcome = await this.openAndResume();
    if (this.connection !== "reconnecting") {
      // leave() ran while the attempt was in flight.
      this.attempt?.close();
      this.attempt = null;
      return;
    }
    const transport = this.attempt;
    this.attempt = null;
    if (outcome.kind === "lost") {
      transport?.close();
      if (n >= policy.maxAttempts) {
        this.giveUp(new BeepBeepError("internal", `Could not reconnect after ${n} attempts`));
      } else this.scheduleAttempt(n + 1, policy);
      return;
    }
    if (outcome.kind === "refused") {
      this.giveUp(outcome.error);
      return;
    }
    const { welcome } = outcome;
    if (!transport || !welcome.resumed || welcome.peerId !== this.selfId) {
      this.giveUp(new BeepBeepError("resume-failed", "The server did not resume this seat"));
      return;
    }
    this.transport = transport;
    this.resumeToken = welcome.resumeToken;
    this.listenTo(transport);
    this.setConnection("connected");
    if (this.deferredReady !== null) {
      const rate = this.deferredReady;
      this.deferredReady = null;
      this.markReady(rate);
    }
  }

  private async openAndResume(): Promise<ResumeOutcome> {
    try {
      this.attempt = await this.init.connect();
    } catch {
      return { kind: "lost" };
    }
    return resumeHandshake(this.attempt, this.resumeToken);
  }

  private giveUp(error: BeepBeepError): void {
    this.attempt?.close();
    this.attempt = null;
    this.events.emit("error", error);
    this.finish();
  }

  /** End the session for good: stop retrying, close the socket and tell the owner. */
  private finish(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.rejectMeasure();
    this.transport.close();
    this.init.onClosed();
    this.setConnection("closed");
  }

  private setConnection(state: ConnectionState): void {
    if (this.connection === state) return;
    this.connection = state;
    this.events.emit("state", state);
  }
}

/** Discontinuities that lie between the first and the last detected Chirp (inclusive). */
function discontinuitiesBetweenChirps(
  discontinuities: readonly Discontinuity[],
  sampleIndexes: readonly number[],
): Discontinuity[] {
  if (sampleIndexes.length < 2) return [];
  const first = Math.min(...sampleIndexes);
  const last = Math.max(...sampleIndexes);
  return discontinuities.filter((d) => d.atSample >= first && d.atSample <= last);
}

function describeDiscontinuities(found: readonly Discontinuity[], sampleRate: number): string {
  const parts = found.map((d) => {
    const what = d.samples > 0 ? `${d.samples} samples missing` : `${-d.samples} samples repeated`;
    return `${what} at sample ${d.atSample} (${(d.atSample / sampleRate).toFixed(3)} s)`;
  });
  return `The recording is not continuous between the first and last Chirp: ${parts.join("; ")}. Reported with zero confidence.`;
}
