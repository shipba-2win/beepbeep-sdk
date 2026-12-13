import type {
  AbortReason,
  BeepBeepSession,
  MicSettings,
  PeerId,
  RoundAborted,
  RoundResult,
} from "@beep-beep/sdk";
import { toWav } from "./diagnostics";
import type { GroundTruthRecord } from "./ground-truth-record";

interface Captured {
  samples: Float32Array;
  sampleRate: number;
}

export interface GroundTruthDeps {
  getSession: () => BeepBeepSession | null;
  log: (label: string, payload: unknown) => void;
  setStatus: (text: string) => void;
}

const el = <T extends HTMLElement>(id: string): T => {
  const found = document.getElementById(id);
  if (!found) throw new Error(`missing #${id}`);
  return found as T;
};

/**
 * "Test at known distance": while the box is ticked, this device saves one record per Round
 * (recording WAV, Report, result or abort reason, true distance, Chirp, UA, mic settings) to the
 * playground server. Tick it on both devices, type the same distance on both, and press "Run" on
 * one of them. Needs exactly two ready Peers so the typed distance is the pair's distance.
 */
export function setUpGroundTruth({ getSession, log, setStatus }: GroundTruthDeps) {
  const enabled = el<HTMLInputElement>("gt-enabled");
  const distance = el<HTMLInputElement>("gt-cm");
  const count = el<HTMLInputElement>("gt-rounds");
  const run = el<HTMLButtonElement>("gt-run");

  let mic: MicSettings | null = null;
  let pending: Captured[] = [];
  let saved = 0;

  async function save(round: {
    roundId: string;
    outcome: GroundTruthRecord["outcome"];
    result: RoundResult | null;
  }): Promise<void> {
    const session = getSession();
    const cm = Number(distance.value);
    if (!session || !enabled.checked) return;
    if (!Number.isFinite(cm) || cm <= 0) {
      log("ground truth", "not saved: type the true distance in cm first");
      return;
    }
    let captured = pending.at(-1) ?? null;
    if (!captured) {
      // The recording is handed over just before the Report is sent, but allow a late one.
      await new Promise((r) => setTimeout(r, 1000));
      captured = pending.at(-1) ?? null;
    }
    pending = [];
    const record: Omit<GroundTruthRecord, "wav"> = {
      kind: "beepbeep-ground-truth",
      version: 1,
      roundId: round.roundId,
      sessionCode: session.code,
      device: { peerId: session.self.id, name: session.self.name },
      trueDistanceCm: cm,
      chirp: session.chirp,
      userAgent: navigator.userAgent,
      mic,
      sampleRate: captured?.sampleRate ?? 0,
      recordedAt: new Date().toISOString(),
      report: round.result?.reports.find((r) => r.peerId === session.self.id) ?? null,
      outcome: round.outcome,
    };
    const form = new FormData();
    form.set("meta", JSON.stringify(record));
    if (captured && captured.samples.length > 0) {
      form.set("wav", toWav(captured.samples, captured.sampleRate), "recording.wav");
    }
    try {
      const res = await fetch("/debug/ground-truth", { method: "POST", body: form });
      if (!res.ok) throw new Error(`server answered ${res.status}`);
      saved++;
      log("ground truth saved", { roundId: round.roundId, trueDistanceCm: cm, total: saved });
    } catch (err) {
      log("ground truth save failed", err);
    }
  }

  run.onclick = async () => {
    const session = getSession();
    try {
      if (!session) throw new Error("create or join a session first");
      const ready = session.peers.filter((p) => p.role === "peer" && p.status === "ready");
      if (ready.length !== 2) {
        throw new Error(
          `a test at a known distance needs exactly 2 ready devices, found ${ready.length}`,
        );
      }
      const rounds = Math.floor(Number(count.value));
      const cm = Number(distance.value);
      if (!(rounds >= 1 && rounds <= 200)) throw new Error("rounds must be between 1 and 200");
      if (!(cm > 0)) throw new Error("type the true distance in cm");
      enabled.checked = true;
      run.disabled = true;
      let ok = 0;
      for (let i = 1; i <= rounds; i++) {
        setStatus(`ground truth: round ${i}/${rounds} at ${cm} cm`);
        try {
          await session.measure();
          ok++;
        } catch (err) {
          log(`ground truth round ${i}`, err);
        }
        await new Promise((r) => setTimeout(r, 800));
      }
      setStatus(`ground truth done: ${ok}/${rounds} Rounds succeeded`);
      log("ground truth run", { rounds, succeeded: ok, trueDistanceCm: cm });
    } catch (err) {
      log("ground truth failed", err);
    } finally {
      run.disabled = false;
    }
  };

  return {
    /** Mic settings the browser applied, from `unlock()`. Logged for every unlock. */
    onUnlock(settings: MicSettings | null): void {
      mic = settings;
      log("mic settings", settings ?? "not reported by this audio engine");
      if (
        settings &&
        (settings.echoCancellation || settings.noiseSuppression || settings.autoGainControl)
      ) {
        log(
          "mic warning",
          "the browser still applies mic processing; ranging will be less accurate",
        );
      }
    },
    onRecording(samples: Float32Array, sampleRate: number): void {
      pending.push({ samples, sampleRate });
      if (pending.length > 4) pending.shift();
    },
    onRound(result: RoundResult): void {
      void save({ roundId: result.roundId, outcome: { status: "result", result }, result });
    },
    onAborted(aborted: RoundAborted): void {
      const outcome = {
        status: "aborted" as const,
        reason: aborted.reason as AbortReason,
        peerId: aborted.peerId as PeerId | null,
      };
      void save({ roundId: aborted.roundId, outcome, result: null });
    },
  };
}
