import type {
  AbortReason,
  ChirpSpec,
  MicSettings,
  PeerId,
  Report,
  RoundResult,
} from "@beep-beep/sdk";

/**
 * One device's record of one Round of a test at a known distance. The playground page builds it,
 * the playground server stores it (`playground/recordings/runs/<session>/<roundId>-<name>.json`
 * next to the recording WAV) and `bun run analyze` reads it. Dev-only: not part of any package.
 */
export interface GroundTruthRecord {
  kind: "beepbeep-ground-truth";
  version: 1;
  roundId: string;
  sessionCode: string;
  device: { peerId: PeerId; name: string };
  /** True distance between the two devices, typed by the user, in cm. */
  trueDistanceCm: number;
  chirp: ChirpSpec;
  userAgent: string;
  /** Settings the browser applied to the mic; null when the engine doesn't report them. */
  mic: MicSettings | null;
  /** Sample rate of the recording in Hz. */
  sampleRate: number;
  recordedAt: string;
  /** This device's Report, taken from the Round result; null when the Round aborted. */
  report: Report | null;
  outcome:
    | { status: "result"; result: RoundResult }
    | { status: "aborted"; reason: AbortReason; peerId: PeerId | null };
  /** File name of the recording WAV next to this JSON; null when no recording was captured. */
  wav: string | null;
}

export function isGroundTruthRecord(value: unknown): value is GroundTruthRecord {
  const r = value as Partial<GroundTruthRecord> | null;
  return (
    typeof r === "object" &&
    r !== null &&
    r.kind === "beepbeep-ground-truth" &&
    r.version === 1 &&
    typeof r.roundId === "string" &&
    typeof r.sessionCode === "string" &&
    typeof r.device?.name === "string" &&
    typeof r.device?.peerId === "string" &&
    typeof r.trueDistanceCm === "number" &&
    Number.isFinite(r.trueDistanceCm) &&
    typeof r.sampleRate === "number" &&
    typeof r.outcome === "object" &&
    r.outcome !== null &&
    (r.outcome.status === "result" || r.outcome.status === "aborted")
  );
}
