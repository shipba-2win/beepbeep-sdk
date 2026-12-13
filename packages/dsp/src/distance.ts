import type { Confidence, Detection, PairDistance, PeerId, Report } from "@beep-beep/protocol";

/** Default speed of sound in air, m/s (about 20 °C). */
export const DEFAULT_SPEED_OF_SOUND = 343;

export type DistanceError =
  | { kind: "not-enough-peers"; count: number }
  | { kind: "duplicate-peer"; peerId: PeerId }
  | { kind: "missing-report"; peerId: PeerId }
  | { kind: "unexpected-report"; peerId: PeerId }
  | { kind: "duplicate-report"; peerId: PeerId }
  | { kind: "invalid-sample-rate"; peerId: PeerId }
  | { kind: "missing-detection"; peerId: PeerId; emitterId: PeerId }
  | { kind: "extra-detection"; peerId: PeerId; emitterId: PeerId }
  | { kind: "duplicate-detection"; peerId: PeerId; emitterId: PeerId }
  | { kind: "missing-self-offset"; peerId: PeerId }
  | { kind: "invalid-speed-of-sound" };

export type DistanceResult<T> = { ok: true; value: T } | { ok: false; error: DistanceError };

export interface DistanceMatrixInput {
  /** Peers of the Round in Slot order. */
  order: readonly PeerId[];
  /** One Report per Peer in `order`. */
  reports: readonly Report[];
  /** Self-offset of each Peer in `order`, in cm. */
  selfOffsetsCm: Readonly<Record<PeerId, number>>;
  /** Speed of sound in m/s. Defaults to {@link DEFAULT_SPEED_OF_SOUND}. */
  speedOfSound?: number;
}

export interface SelfOffsetInput {
  /** The Peer whose Self-offset is solved. */
  peerId: PeerId;
  /** The other Peer of the calibration Round. */
  otherId: PeerId;
  /** Reports of both Peers; each must hold exactly one Detection per Emitter (`peerId`, `otherId`). */
  reports: readonly Report[];
  /** Known distance between the two Peers, in cm. */
  knownDistanceCm: number;
  /** Self-offset of the other Peer, in cm. */
  otherSelfOffsetCm: number;
  speedOfSound?: number;
}

const fail = (error: DistanceError): { ok: false; error: DistanceError } => ({ ok: false, error });

/** Per-Peer lookup of Detections by Emitter, validated against the expected Emitters. */
interface PeerView {
  sampleRate: number;
  detections: Map<PeerId, Detection>;
}

function viewReports(
  emitters: readonly PeerId[],
  reports: readonly Report[],
): DistanceResult<Map<PeerId, PeerView>> {
  const views = new Map<PeerId, PeerView>();
  const expected = new Set(emitters);
  for (const report of reports) {
    if (!expected.has(report.peerId))
      return fail({ kind: "unexpected-report", peerId: report.peerId });
    if (views.has(report.peerId)) return fail({ kind: "duplicate-report", peerId: report.peerId });
    if (!Number.isFinite(report.sampleRate) || report.sampleRate <= 0) {
      return fail({ kind: "invalid-sample-rate", peerId: report.peerId });
    }
    const detections = new Map<PeerId, Detection>();
    for (const d of report.detections) {
      if (!expected.has(d.emitterId)) {
        return fail({ kind: "extra-detection", peerId: report.peerId, emitterId: d.emitterId });
      }
      if (detections.has(d.emitterId)) {
        return fail({ kind: "duplicate-detection", peerId: report.peerId, emitterId: d.emitterId });
      }
      detections.set(d.emitterId, d);
    }
    for (const emitterId of emitters) {
      if (!detections.has(emitterId)) {
        return fail({ kind: "missing-detection", peerId: report.peerId, emitterId });
      }
    }
    views.set(report.peerId, { sampleRate: report.sampleRate, detections });
  }
  for (const peerId of emitters) {
    if (!views.has(peerId)) return fail({ kind: "missing-report", peerId });
  }
  return { ok: true, value: views };
}

/**
 * Interval in seconds the Peer measured between `a`'s and `b`'s Chirps (b minus a), in its own
 * sample rate. Callers must have validated the view.
 */
function interval(view: PeerView, a: PeerId, b: PeerId): number {
  const da = view.detections.get(a) as Detection;
  const db = view.detections.get(b) as Detection;
  return (db.sampleIndex - da.sampleIndex) / view.sampleRate;
}

/**
 * BeepBeep: D_ab = c/2 · (Δ_a − Δ_b) + (offset_a + offset_b) / 2, with Δ_x the Interval Peer x
 * measured between a's and b's Chirps in its own recording. Returns metres.
 */
function pairMetres(
  va: PeerView,
  vb: PeerView,
  a: PeerId,
  b: PeerId,
  offsetACm: number,
  offsetBCm: number,
  c: number,
): number {
  const dA = interval(va, a, b);
  const dB = interval(vb, a, b);
  return (c / 2) * (dA - dB) + (offsetACm + offsetBCm) / 200;
}

/**
 * Assign each Report's Detections to their Emitters and compute the Pair Distance of every pair
 * in `order`. The Confidence of a pair is the lowest Confidence of the four Detections it uses.
 * Fails, instead of guessing, if any Report lacks a Detection for an Emitter in `order`, has one
 * for a Peer outside it, or if a Peer has no Report.
 */
export function computeDistanceMatrix(input: DistanceMatrixInput): DistanceResult<PairDistance[]> {
  const { order, reports, selfOffsetsCm } = input;
  const c = input.speedOfSound ?? DEFAULT_SPEED_OF_SOUND;
  if (!Number.isFinite(c) || c <= 0) return fail({ kind: "invalid-speed-of-sound" });
  if (order.length < 2) return fail({ kind: "not-enough-peers", count: order.length });
  const seen = new Set<PeerId>();
  for (const id of order) {
    if (seen.has(id)) return fail({ kind: "duplicate-peer", peerId: id });
    seen.add(id);
    if (!Number.isFinite(selfOffsetsCm[id]))
      return fail({ kind: "missing-self-offset", peerId: id });
  }
  const viewed = viewReports(order, reports);
  if (!viewed.ok) return viewed;
  const views = viewed.value;

  const distances: PairDistance[] = [];
  for (let i = 0; i < order.length; i++) {
    for (let j = i + 1; j < order.length; j++) {
      const a = order[i] as PeerId;
      const b = order[j] as PeerId;
      const va = views.get(a) as PeerView;
      const vb = views.get(b) as PeerView;
      const metres = pairMetres(
        va,
        vb,
        a,
        b,
        selfOffsetsCm[a] as number,
        selfOffsetsCm[b] as number,
        c,
      );
      const confidence: Confidence = Math.min(
        ...[va, vb].flatMap((v) =>
          [a, b].map((e) => (v.detections.get(e) as Detection).confidence),
        ),
      );
      distances.push({ a, b, cm: metres * 100, confidence });
    }
  }
  return { ok: true, value: distances };
}

/**
 * Calibration: solve a Peer's Self-offset (cm) from a Round with one other Peer at a known
 * distance, by inverting the BeepBeep formula: offset_a = 2·D − offset_b − c·(Δ_a − Δ_b).
 * The result is not clamped; noisy input can yield a slightly negative value.
 */
export function solveSelfOffset(input: SelfOffsetInput): DistanceResult<number> {
  const { peerId: a, otherId: b, reports, knownDistanceCm } = input;
  const c = input.speedOfSound ?? DEFAULT_SPEED_OF_SOUND;
  if (!Number.isFinite(c) || c <= 0) return fail({ kind: "invalid-speed-of-sound" });
  if (a === b) return fail({ kind: "duplicate-peer", peerId: a });
  const viewed = viewReports([a, b], reports);
  if (!viewed.ok) return viewed;
  const va = viewed.value.get(a) as PeerView;
  const vb = viewed.value.get(b) as PeerView;
  // pairMetres with offset_a = 0 gives c/2·(Δa − Δb) + offset_b/2.
  const partialCm = pairMetres(va, vb, a, b, 0, input.otherSelfOffsetCm, c) * 100;
  return { ok: true, value: 2 * (knownDistanceCm - partialCm) };
}
