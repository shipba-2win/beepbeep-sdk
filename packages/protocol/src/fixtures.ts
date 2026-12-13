import {
  DEFAULT_CHIRP_SPEC,
  type HealthResponse,
  type Peer,
  type RoundAborted,
  type RoundResult,
} from "./domain";
import type { ClientMessageInput, ServerMessage, SessionState } from "./messages";

/**
 * Example data for UI development and tests.
 *
 * The Round is geometrically consistent: laptop at (0, 0), Pixel at (120, 0) and iPhone at
 * (40, 90) in cm, speed of sound 343 m/s, zero Self-offsets, Slots 500 ms apart. Applying the
 * BeepBeep formula to `roundResult.reports` gives `roundResult.distances`, and
 * `roundResult.layout` is the true geometry in the Layout frame.
 */

export const peers = {
  laptop: {
    id: "p_laptop",
    name: "Ana's laptop",
    role: "peer",
    status: "ready",
    sampleRate: 48_000,
    selfOffsetCm: 0,
  },
  pixel: {
    id: "p_pixel",
    name: "Pixel 8",
    role: "peer",
    status: "ready",
    sampleRate: 48_000,
    selfOffsetCm: 0,
  },
  iphone: {
    id: "p_iphone",
    name: "iPhone",
    role: "peer",
    status: "ready",
    sampleRate: 44_100,
    selfOffsetCm: 0,
  },
  observer: {
    id: "p_monitor",
    name: "Monitor",
    role: "observer",
    status: "connected",
    sampleRate: null,
    selfOffsetCm: 0,
  },
} as const satisfies Record<string, Peer>;

export const sessionState: SessionState = {
  code: "K7PX2M",
  chirp: DEFAULT_CHIRP_SPEC,
  peers: [peers.laptop, peers.pixel, peers.iphone, peers.observer],
  round: null,
};

export const sessionStateDuringRound: SessionState = {
  ...sessionState,
  round: { roundId: "r_0001", phase: "emitting" },
};

export const roundResult: RoundResult = {
  roundId: "r_0001",
  order: ["p_laptop", "p_pixel", "p_iphone"],
  distances: [
    { a: "p_laptop", b: "p_pixel", cm: 120.0, confidence: 0.97 },
    { a: "p_laptop", b: "p_iphone", cm: 98.5, confidence: 0.91 },
    { a: "p_pixel", b: "p_iphone", cm: 120.4, confidence: 0.89 },
  ],
  layout: [
    { peerId: "p_laptop", x: 0, y: 0 },
    { peerId: "p_pixel", x: 120.0, y: 0 },
    { peerId: "p_iphone", x: 40.0, y: 90.0 },
  ],
  reports: [
    {
      peerId: "p_laptop",
      sampleRate: 48_000,
      detections: [
        { emitterId: "p_laptop", sampleIndex: 13377.6, confidence: 0.99 },
        { emitterId: "p_pixel", sampleIndex: 37545.53, confidence: 0.97 },
        { emitterId: "p_iphone", sampleIndex: 61515.43, confidence: 0.92 },
      ],
    },
    {
      peerId: "p_pixel",
      sampleRate: 48_000,
      detections: [
        { emitterId: "p_laptop", sampleIndex: 10387.13, confidence: 0.98 },
        { emitterId: "p_pixel", sampleIndex: 34219.2, confidence: 0.99 },
        { emitterId: "p_iphone", sampleIndex: 58387.71, confidence: 0.89 },
      ],
    },
    {
      peerId: "p_iphone",
      sampleRate: 44_100,
      detections: [
        { emitterId: "p_laptop", sampleIndex: 11407.41, confidence: 0.91 },
        { emitterId: "p_pixel", sampleIndex: 33485.6, confidence: 0.9 },
        { emitterId: "p_iphone", sampleIndex: 55380.78, confidence: 0.99 },
      ],
    },
  ],
  completedAt: 1_765_000_000_000,
};

/**
 * The same Round when the iPhone's microphone can't hear the others (their Detections in its
 * Report are noise): the server drops the two pairs involving the iPhone and keeps laptop-pixel.
 * Fewer than 3 Peers are connected by the remaining pair, so there is no layout.
 */
export const roundResultPartial: RoundResult = {
  ...roundResult,
  roundId: "r_0003",
  distances: [{ a: "p_laptop", b: "p_pixel", cm: 120.0, confidence: 0.97 }],
  dropped: [
    { a: "p_laptop", b: "p_iphone", reason: "low-confidence" },
    { a: "p_pixel", b: "p_iphone", reason: "low-confidence" },
  ],
  layout: null,
  reports: roundResult.reports.map((report) =>
    report.peerId === "p_iphone"
      ? {
          ...report,
          detections: report.detections.map((d) =>
            d.emitterId === "p_iphone" ? d : { ...d, confidence: 0.08 },
          ),
        }
      : report,
  ),
};

export const roundAborted: RoundAborted = {
  roundId: "r_0002",
  reason: "low-confidence",
  peerId: "p_iphone",
};

export const health: HealthResponse = {
  status: "ok",
  uptimeS: 3600,
  sessions: 1,
  peers: 4,
  protocolVersion: 1,
};

/** One example of every client -> server message. */
export const clientMessages = {
  hello: { type: "hello", v: 1 },
  helloResume: { type: "hello", v: 1, resumeToken: "rt_6f1c0a9e2b7d4c58" },
  create: { type: "session.create", name: "Ana's laptop", chirp: DEFAULT_CHIRP_SPEC },
  join: { type: "session.join", code: "K7PX2M", name: "Pixel 8", role: "peer" },
  joinObserver: { type: "session.join", code: "K7PX2M", name: "Monitor", role: "observer" },
  ready: { type: "peer.ready", sampleRate: 48_000, selfOffsetCm: 0 },
  request: { type: "round.request" },
  requestSubset: { type: "round.request", peers: ["p_laptop", "p_pixel"] },
  armed: { type: "round.armed", roundId: "r_0001" },
  report: {
    type: "round.report",
    roundId: "r_0001",
    sampleRate: 48_000,
    detections: roundResult.reports[0]?.detections ?? [],
  },
  leave: { type: "session.leave" },
  ping: { type: "ping", t: 1 },
} as const satisfies Record<string, ClientMessageInput>;

/** One example of every server -> client message. */
export const serverMessages = {
  welcome: {
    type: "welcome",
    peerId: "p_laptop",
    resumeToken: "rt_6f1c0a9e2b7d4c58",
    resumed: false,
  },
  state: { type: "session.state", state: sessionState },
  start: {
    type: "round.start",
    roundId: "r_0001",
    order: ["p_laptop", "p_pixel", "p_iphone"],
    slotMs: 500,
  },
  emit: { type: "round.emit", roundId: "r_0001" },
  stop: { type: "round.stop", roundId: "r_0001" },
  result: { type: "round.result", result: roundResult },
  resultPartial: { type: "round.result", result: roundResultPartial },
  aborted: { type: "round.aborted", ...roundAborted },
  error: {
    type: "error",
    code: "session-not-found",
    message: "No session K7PX2Q",
    inReplyTo: "session.join",
  },
  pong: { type: "pong", t: 1 },
} as const satisfies Record<string, ServerMessage>;
