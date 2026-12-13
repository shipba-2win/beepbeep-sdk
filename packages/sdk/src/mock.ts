import {
  type AbortReason,
  type ChirpSpec,
  DEFAULT_CHIRP_SPEC,
  type Detection,
  type DroppedPair,
  type PairDistance,
  type Peer,
  type PeerId,
  type PeerRole,
  type Position,
  type Report,
  type RoundAborted,
  type RoundPhase,
  type RoundResult,
  SESSION_CODE_ALPHABET,
  SESSION_CODE_LENGTH,
  SessionCode,
} from "@beep-beep/protocol";
import { Emitter } from "./emitter";
import { applyPairBias, type PairBiasTable, pairBiasKey } from "./pair-bias";
import { type MeasureOptions, measureRepeated, type RepeatedMeasureResult } from "./repeat";
import {
  type BeepBeepClient,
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

export interface MockClientOptions {
  /** Fake Peers already present in any Session you create or join. Default 2. */
  otherPeers?: number;
  /** Simulated one-way server latency in ms. Default 30. */
  latencyMs?: number;
  /** Slot length in ms; a Round takes about `peers × slotMs`. Default 500. */
  slotMs?: number;
  /** Standard deviation of distance error in cm. Default 1.5. */
  noiseCm?: number;
  /** Size of the square room fake Peers are placed in, in cm. Default 300. */
  roomCm?: number;
  /** Seed for repeatable positions and noise. Default random. */
  seed?: number;
  /** Speed of sound in m/s. Default 343. */
  speedOfSound?: number;
  /** This device's Self-offset in cm. Default 0. */
  selfOffsetCm?: number;
  /** Pair bias in cm, as for the real client's `pairBiasCm` option. Default none. */
  pairBiasCm?: Record<string, number>;
  /**
   * Make `join` reject with `session-not-found` for codes this mock never created, like a real
   * server. Default false: any well-formed code joins, so demos can hard-code one.
   */
  strictJoin?: boolean;
}

/** Controls for driving the mock from a demo or test. */
export interface MockControls {
  /** Make the next Round abort with `reason` (after it starts). */
  abortNextRound(reason: AbortReason, peerId?: PeerId): void;
  /** Add a fake member to the current Session. */
  addPeer(name?: string, role?: PeerRole): Peer;
  /** Remove a member from the current Session. */
  removePeer(peerId: PeerId): void;
  /** Move a Peer (including self) to a position in cm. */
  movePeer(peerId: PeerId, x: number, y: number): void;
  /** Current true positions in cm, keyed by Peer id. */
  positions(): Record<PeerId, { x: number; y: number }>;
  /**
   * A deaf Peer can't hear any Chirp but its own: its Detections of the others are noise, so
   * the server rule drops every pair involving it (`low-confidence`) and the Round aborts only
   * if no pair remains. `deaf` defaults to true; pass false to restore it.
   */
  setDeaf(peerId: PeerId, deaf?: boolean): void;
  /** Simulate a connection drop lasting `ms`. A running Round aborts with `peer-dropped`. */
  dropConnection(ms: number): void;
}

export interface MockBeepBeepClient extends BeepBeepClient {
  readonly simulate: MockControls;
}

const FAKE_NAMES = ["Pixel 8", "iPhone", "Galaxy S24", "MacBook", "ThinkPad", "iPad", "OnePlus"];

/**
 * A {@link BeepBeepClient} with no server, microphone or second device. Fake Peers sit at
 * random positions in a room; `measure()` resolves with a plausible, internally consistent
 * Round (Reports and Distance Matrix agree) after realistic delays.
 */
export function createMockClient(options: MockClientOptions = {}): MockBeepBeepClient {
  const cfg = {
    otherPeers: options.otherPeers ?? 2,
    latencyMs: options.latencyMs ?? 30,
    slotMs: options.slotMs ?? 500,
    noiseCm: options.noiseCm ?? 1.5,
    roomCm: options.roomCm ?? 300,
    speedOfSoundCmS: (options.speedOfSound ?? 343) * 100,
    selfOffsetCm: options.selfOffsetCm ?? 0,
  };
  const rand = mulberry32(options.seed ?? Math.floor(Math.random() * 2 ** 31));
  let audioUnlocked = false;
  let session: MockSession | null = null;
  const createdCodes = new Set<SessionCode>();
  const pairBias: PairBiasTable = { ...options.pairBiasCm };
  const pendingAborts: { reason: AbortReason; peerId: PeerId | null }[] = [];

  const randomPosition = () => ({ x: rand() * cfg.roomCm, y: rand() * cfg.roomCm });
  let idCounter = 0;
  const newId = () => `p_${(++idCounter).toString(36)}${Math.floor(rand() * 1e6).toString(36)}`;

  const open = async (code: SessionCode, name: string, role: PeerRole, chirp: ChirpSpec) => {
    if (session) await session.leave();
    await sleep(cfg.latencyMs * 2);
    const self: Peer = {
      id: newId(),
      name,
      role,
      status: role === "peer" && audioUnlocked ? "ready" : "connected",
      sampleRate: role === "peer" && audioUnlocked ? 48_000 : null,
      selfOffsetCm: cfg.selfOffsetCm,
    };
    session = new MockSession(
      code,
      chirp,
      self,
      randomPosition(),
      cfg,
      rand,
      pendingAborts,
      pairBias,
      () => {
        session = null;
      },
    );
    for (let i = 0; i < cfg.otherPeers; i++) controls.addPeer();
    return session;
  };

  const requireSession = () => {
    if (!session) throw new BeepBeepError("not-in-session", "Create or join a session first");
    return session;
  };

  const controls: MockControls = {
    abortNextRound: (reason, peerId) => pendingAborts.push({ reason, peerId: peerId ?? null }),
    addPeer: (name, role = "peer") => {
      const s = requireSession();
      const peer: Peer = {
        id: newId(),
        name: name ?? FAKE_NAMES[s.peers.length % FAKE_NAMES.length] ?? "Device",
        role,
        status: role === "peer" ? "ready" : "connected",
        sampleRate: role === "peer" ? (rand() < 0.3 ? 44_100 : 48_000) : null,
        selfOffsetCm: 0,
      };
      s.addMember(peer, randomPosition());
      return peer;
    },
    removePeer: (peerId) => requireSession().removeMember(peerId),
    movePeer: (peerId, x, y) => requireSession().move(peerId, x, y),
    positions: () => requireSession().positionsSnapshot(),
    setDeaf: (peerId, deaf = true) => requireSession().setDeaf(peerId, deaf),
    dropConnection: (ms) => requireSession().drop(ms),
  };

  return {
    simulate: controls,
    async unlockAudio() {
      audioUnlocked = true;
      session?.markSelfReady();
    },
    async create({ name, chirp }: CreateSessionOptions) {
      const code = randomCode(rand);
      createdCodes.add(code);
      return open(code, name, "peer", chirp ?? DEFAULT_CHIRP_SPEC);
    },
    async join(code: SessionCode, { name, role = "peer" }: JoinSessionOptions) {
      if (!SessionCode.safeParse(code).success || (options.strictJoin && !createdCodes.has(code))) {
        await sleep(cfg.latencyMs * 2);
        throw new BeepBeepError("session-not-found", `No session ${code}`);
      }
      return open(code, name, role, DEFAULT_CHIRP_SPEC);
    },
  };
}

type MockConfig = {
  latencyMs: number;
  slotMs: number;
  noiseCm: number;
  speedOfSoundCmS: number;
};

class MockSession implements BeepBeepSession {
  private readonly events = new Emitter<SessionEvents>();
  private members: Peer[];
  private readonly pos = new Map<PeerId, { x: number; y: number }>();
  private roundCounter = 0;
  private readonly deaf = new Set<PeerId>();
  private abortCurrent: ((a: RoundAborted) => void) | null = null;
  connection: ConnectionState = "connected";
  roundPhase: RoundPhase | "idle" = "idle";

  constructor(
    readonly code: SessionCode,
    readonly chirp: ChirpSpec,
    private selfPeer: Peer,
    selfPos: { x: number; y: number },
    private readonly cfg: MockConfig,
    private readonly rand: () => number,
    private readonly pendingAborts: { reason: AbortReason; peerId: PeerId | null }[],
    private readonly pairBias: PairBiasTable,
    private readonly onClose: () => void,
  ) {
    this.members = [selfPeer];
    this.pos.set(selfPeer.id, selfPos);
  }

  get self(): Peer {
    return this.selfPeer;
  }

  get peers(): readonly Peer[] {
    return this.members;
  }

  on<E extends keyof SessionEvents>(event: E, handler: (p: SessionEvents[E]) => void) {
    return this.events.on(event, handler);
  }

  // --- controls -------------------------------------------------------------

  addMember(peer: Peer, position: { x: number; y: number }) {
    this.members = [...this.members, peer];
    this.pos.set(peer.id, position);
    this.events.emit("peers", this.members);
  }

  removeMember(peerId: PeerId) {
    if (peerId === this.selfPeer.id) throw new BeepBeepError("forbidden", "Use leave() for self");
    if (!this.members.some((p) => p.id === peerId)) {
      throw new BeepBeepError("peer-not-found", `No peer ${peerId}`);
    }
    this.members = this.members.filter((p) => p.id !== peerId);
    this.pos.delete(peerId);
    this.abortCurrent?.({ roundId: this.currentRoundId(), reason: "peer-dropped", peerId });
    this.events.emit("peers", this.members);
  }

  move(peerId: PeerId, x: number, y: number) {
    if (!this.pos.has(peerId)) throw new BeepBeepError("peer-not-found", `No peer ${peerId}`);
    this.pos.set(peerId, { x, y });
  }

  positionsSnapshot() {
    return Object.fromEntries([...this.pos].map(([id, p]) => [id, { ...p }]));
  }

  setDeaf(peerId: PeerId, deaf: boolean) {
    if (!this.pos.has(peerId)) throw new BeepBeepError("peer-not-found", `No peer ${peerId}`);
    if (deaf) this.deaf.add(peerId);
    else this.deaf.delete(peerId);
  }

  pairBiasCm(): Record<string, number> {
    return { ...this.pairBias };
  }

  markSelfReady() {
    if (this.selfPeer.role !== "peer") return;
    this.updateSelf({ status: "ready", sampleRate: 48_000 });
  }

  drop(ms: number) {
    this.setConnection("reconnecting");
    this.abortCurrent?.({
      roundId: this.currentRoundId(),
      reason: "peer-dropped",
      peerId: this.selfPeer.id,
    });
    setTimeout(() => {
      if (this.connection === "reconnecting") this.setConnection("connected");
    }, ms);
  }

  // --- public API -----------------------------------------------------------

  measure(): Promise<RoundResult>;
  measure(options: MeasureOptions): Promise<RepeatedMeasureResult>;
  async measure(options?: MeasureOptions): Promise<RoundResult | RepeatedMeasureResult> {
    if (options === undefined) return this.measureOnce();
    return measureRepeated(options, {
      runRound: () => this.measureOnce(options.peers),
      idle: async () => {},
    });
  }

  private async measureOnce(peers?: readonly PeerId[]): Promise<RoundResult> {
    if (this.connection !== "connected") throw new BeepBeepError("internal", "Not connected");
    if (this.selfPeer.role !== "peer") {
      throw new BeepBeepError("forbidden", "Observers can't request Rounds");
    }
    if (this.roundPhase !== "idle") throw new BeepBeepError("busy", "A Round is already running");
    const order = this.participants(peers);

    const roundId = `r_${(++this.roundCounter).toString().padStart(4, "0")}`;
    const planned = this.pendingAborts.shift();

    return new Promise<RoundResult>((resolve, reject) => {
      const timers: ReturnType<typeof setTimeout>[] = [];
      const finish = () => {
        for (const t of timers) clearTimeout(t);
        this.abortCurrent = null;
        this.setPhase("idle");
      };
      this.abortCurrent = (aborted) => {
        finish();
        this.events.emit("aborted", aborted);
        reject(new RoundAbortedError(aborted));
      };
      const at = (ms: number, fn: () => void) => timers.push(setTimeout(fn, ms));

      const { latencyMs, slotMs } = this.cfg;
      const emitStart = latencyMs * 2;
      const collectStart = emitStart + order.length * slotMs;
      const end = collectStart + slotMs * 0.6 + latencyMs * 2;

      this.setPhase("arming");
      at(emitStart, () => this.setPhase("emitting"));
      at(collectStart, () => this.setPhase("collecting"));
      at(end, () => {
        if (planned) {
          this.abortCurrent?.({ roundId, reason: planned.reason, peerId: planned.peerId });
          return;
        }
        const simulated = this.simulateRound(roundId, order);
        if (simulated.distances.length === 0) {
          const deafPeer = order.find((p) => this.deaf.has(p.id));
          this.abortCurrent?.({
            roundId,
            reason: "low-confidence",
            peerId: deafPeer?.id ?? null,
          });
          return;
        }
        const result = applyPairBias(simulated, this.pairBias);
        finish();
        this.events.emit("round", result);
        resolve(result);
      });
    });
  }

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
    if (this.selfPeer.role !== "peer")
      throw new BeepBeepError("forbidden", "Observers can't calibrate");
    if (peerId === this.selfPeer.id || !this.members.some((p) => p.id === peerId)) {
      throw new BeepBeepError("peer-not-found", `No other peer ${peerId}`);
    }
    const result = await this.measure({ ...options, peers: [this.selfPeer.id, peerId] });
    const pair = result.pairs.find(
      (d) =>
        (d.a === peerId || d.b === peerId) &&
        (d.a === this.selfPeer.id || d.b === this.selfPeer.id),
    );
    if (!pair) throw new BeepBeepError("peer-not-found", `Peer ${peerId} wasn't in the Round`);
    if (pair.cm === null) throw new BeepBeepError("internal", "The Rounds disagree on this pair");
    // The result includes this pair's current bias; take it out to get the raw distance.
    const key = pairBiasKey(this.selfPeer.id, peerId);
    const previousBias = this.pairBias[key] ?? 0;
    const measuredCm = pair.cm - previousBias;
    if (options.mode === "pair-bias") {
      const pairBiasCm = knownDistanceCm - measuredCm;
      this.pairBias[key] = pairBiasCm;
      return { pairBiasCm };
    }
    // D = base + (offSelf + offPeer) / 2, so moving D by Δ needs offSelf to move by 2Δ.
    const selfOffsetCm = this.selfPeer.selfOffsetCm + 2 * (knownDistanceCm - measuredCm);
    const max = options.maxSelfOffsetCm ?? DEFAULT_MAX_SELF_OFFSET_CM;
    if (!(selfOffsetCm >= 0 && selfOffsetCm <= max)) {
      throw new CalibrationError(selfOffsetCm, measuredCm, knownDistanceCm, max);
    }
    this.updateSelf({ selfOffsetCm: round1(selfOffsetCm) });
    return { selfOffsetCm: this.selfPeer.selfOffsetCm };
  }

  async leave() {
    if (this.connection === "closed") return;
    this.abortCurrent?.({
      roundId: this.currentRoundId(),
      reason: "peer-dropped",
      peerId: this.selfPeer.id,
    });
    this.setConnection("closed");
    this.onClose();
  }

  // --- internals ------------------------------------------------------------

  /** The Peers a Round runs over: every Ready Peer, or the requested subset (same checks as the server). */
  private participants(peers?: readonly PeerId[]): Peer[] {
    const ready = this.members.filter((p) => p.role === "peer" && p.status === "ready");
    if (peers === undefined) {
      if (ready.length < 2) throw new BeepBeepError("not-enough-peers", "Need 2 Ready Peers");
      return ready;
    }
    const wanted = new Set(peers);
    for (const id of wanted) {
      const member = this.members.find((p) => p.id === id);
      if (member?.role !== "peer") {
        throw new BeepBeepError("peer-not-found", `No peer ${id} in this Session`);
      }
    }
    const order = ready.filter((p) => wanted.has(p.id));
    if (order.length < wanted.size || order.length < 2) {
      throw new BeepBeepError("not-enough-peers", "Need 2 distinct Ready Peers");
    }
    return order;
  }

  /**
   * Builds Reports the way real Peers would see them (each with its own recording start and
   * sample rate), then derives distances from them with the BeepBeep formula.
   * The real distance math lives in @beep-beep/dsp; this stand-in only has to be plausible.
   */
  private simulateRound(roundId: string, order: Peer[]): RoundResult {
    const c = this.cfg.speedOfSoundCmS;
    const emitAt = (i: number) => 0.3 + i * (this.cfg.slotMs / 1000);
    const recStart = new Map(order.map((p) => [p.id, this.rand() * 0.1]));
    const dist = (a: PeerId, b: PeerId) => {
      const pa = this.pos.get(a);
      const pb = this.pos.get(b);
      return pa && pb ? Math.hypot(pa.x - pb.x, pa.y - pb.y) : 0;
    };

    const reports: Report[] = order.map((rec) => {
      const sr = rec.sampleRate ?? 48_000;
      // Per-index noise that yields ~noiseCm std on each distance.
      const sigma = (this.cfg.noiseCm * sr) / c / Math.SQRT2;
      const detections: Detection[] = order.map((em, i) => {
        const t = emitAt(i) + dist(em.id, rec.id) / c - (recStart.get(rec.id) ?? 0);
        return {
          emitterId: em.id,
          sampleIndex: round2(Math.max(0, t * sr + gaussian(this.rand) * sigma)),
          confidence: round2(
            em.id === rec.id
              ? 0.97 + this.rand() * 0.03
              : this.deaf.has(rec.id)
                ? this.rand() * 0.2
                : 0.85 + this.rand() * 0.14,
          ),
        };
      });
      return { peerId: rec.id, sampleRate: sr, detections };
    });

    const seconds = (peer: PeerId, emitter: PeerId) => {
      const r = reports.find((x) => x.peerId === peer);
      const d = r?.detections.find((x) => x.emitterId === emitter);
      return r && d ? d.sampleIndex / r.sampleRate : 0;
    };
    const conf = (peer: PeerId, emitter: PeerId) =>
      reports.find((x) => x.peerId === peer)?.detections.find((x) => x.emitterId === emitter)
        ?.confidence ?? 0;

    const distances: PairDistance[] = [];
    const dropped: DroppedPair[] = [];
    for (let i = 0; i < order.length; i++) {
      for (let j = i + 1; j < order.length; j++) {
        const a = order[i] as Peer;
        const b = order[j] as Peer;
        if (this.deaf.has(a.id) || this.deaf.has(b.id)) {
          dropped.push({ a: a.id, b: b.id, reason: "low-confidence" });
          continue;
        }
        const intervalA = seconds(a.id, b.id) - seconds(a.id, a.id);
        const intervalB = seconds(b.id, b.id) - seconds(b.id, a.id);
        const cm = (c / 2) * (intervalA - intervalB) + (a.selfOffsetCm + b.selfOffsetCm) / 2;
        distances.push({
          a: a.id,
          b: b.id,
          cm: round1(cm),
          confidence: round2(Math.min(conf(a.id, b.id), conf(b.id, a.id))),
        });
      }
    }
    return {
      roundId,
      order: order.map((p) => p.id),
      distances,
      ...(dropped.length > 0 ? { dropped } : {}),
      layout: this.layoutOf(
        order.map((p) => p.id).filter((id) => distances.some((d) => d.a === id || d.b === id)),
      ),
      reports,
      completedAt: Date.now(),
    };
  }

  /**
   * True positions moved into the Layout frame (`order[0]` at the origin, `order[1]` on +x,
   * first off-axis Peer at y > 0). The real solver (MDS from the Distance Matrix) lives in
   * @beep-beep/dsp; the mock only has to return the same shape and frame.
   */
  private layoutOf(order: PeerId[]): Position[] | null {
    if (order.length < 3) return null;
    const pts = order.map((id) => this.pos.get(id) ?? { x: 0, y: 0 });
    const origin = pts[0] as { x: number; y: number };
    const axis = pts[1] as { x: number; y: number };
    const angle = Math.atan2(axis.y - origin.y, axis.x - origin.x);
    const cos = Math.cos(-angle);
    const sin = Math.sin(-angle);
    const rotated = pts.map(({ x, y }) => {
      const dx = x - origin.x;
      const dy = y - origin.y;
      return { x: dx * cos - dy * sin, y: dx * sin + dy * cos };
    });
    const flip = (rotated.find((p) => Math.abs(p.y) > 1e-6)?.y ?? 1) < 0 ? -1 : 1;
    // `+ 0` turns -0 into 0 so results compare and serialize cleanly.
    return order.map((peerId, i) => ({
      peerId,
      x: round1(rotated[i]?.x ?? 0) + 0,
      y: round1(flip * (rotated[i]?.y ?? 0)) + 0,
    }));
  }

  private currentRoundId() {
    return `r_${this.roundCounter.toString().padStart(4, "0")}`;
  }

  private updateSelf(patch: Partial<Peer>) {
    this.selfPeer = { ...this.selfPeer, ...patch };
    this.members = this.members.map((p) => (p.id === this.selfPeer.id ? this.selfPeer : p));
    this.events.emit("peers", this.members);
  }

  private setPhase(phase: RoundPhase | "idle") {
    this.roundPhase = phase;
    this.events.emit("roundPhase", phase);
  }

  private setConnection(state: ConnectionState) {
    this.connection = state;
    this.events.emit("state", state);
  }
}

// --- helpers ----------------------------------------------------------------

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const round1 = (n: number) => Math.round(n * 10) / 10;
const round2 = (n: number) => Math.round(n * 100) / 100;

function randomCode(rand: () => number): SessionCode {
  let code = "";
  for (let i = 0; i < SESSION_CODE_LENGTH; i++) {
    code += SESSION_CODE_ALPHABET[Math.floor(rand() * SESSION_CODE_ALPHABET.length)];
  }
  return code;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gaussian(rand: () => number): number {
  const u = 1 - rand();
  const v = rand();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}
