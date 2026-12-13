import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_SPEED_OF_SOUND, synthesizeRecording } from "@beep-beep/dsp";
import { DEFAULT_CHIRP_SPEC, type Report, type RoundResult } from "@beep-beep/sdk";
import { analyze, formatAnalysis, loadRecords, median, quantile, std } from "./analysis";
import { toWav } from "./diagnostics";
import type { GroundTruthRecord } from "./ground-truth-record";

const dir = mkdtempSync(join(tmpdir(), "bb-analysis-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const SR = 48_000;
const CLEAN_MIC = { echoCancellation: false, noiseSuppression: false, autoGainControl: false };

function resultOf(
  roundId: string,
  a: string,
  b: string,
  cm: number,
  reports: Report[] = [],
): RoundResult {
  return {
    roundId,
    order: [a, b],
    distances: [{ a, b, cm, confidence: 0.9 }],
    layout: null,
    reports,
    completedAt: 0,
  };
}

function write(record: GroundTruthRecord, wav?: Float32Array): void {
  const base = `${record.roundId}-${record.device.name}`;
  writeFileSync(
    join(dir, `${base}.json`),
    JSON.stringify({ ...record, wav: wav ? `${base}.wav` : null }),
  );
  if (wav) writeFileSync(join(dir, `${base}.wav`), new Uint8Array(0)); // replaced below
}

async function writeWithWav(record: GroundTruthRecord, wav: Float32Array): Promise<void> {
  write(record, wav);
  const base = `${record.roundId}-${record.device.name}`;
  await Bun.write(join(dir, `${base}.wav`), await toWav(wav, SR).arrayBuffer());
}

function record(
  roundId: string,
  device: { peerId: string; name: string },
  trueDistanceCm: number,
  outcome: GroundTruthRecord["outcome"],
  extra: Partial<GroundTruthRecord> = {},
): GroundTruthRecord {
  return {
    kind: "beepbeep-ground-truth",
    version: 1,
    roundId,
    sessionCode: "S1",
    device,
    trueDistanceCm,
    chirp: DEFAULT_CHIRP_SPEC,
    userAgent: "test",
    mic: CLEAN_MIC,
    sampleRate: SR,
    recordedAt: "2025-01-01T00:00:00Z",
    report: null,
    outcome,
    wav: null,
    ...extra,
  };
}

describe("statistics", () => {
  test("median, quantile and std", () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(quantile([1, 2, 3, 4], 0.25)).toBeCloseTo(1.75);
    expect(std([2, 4, 4, 4, 5, 5, 7, 9])).toBeCloseTo(2.138, 2);
    expect(std([5])).toBe(0);
  });
});

describe("per-pair table", () => {
  test("reports success rate, aborts, bias, spread and slope from records with known bias", async () => {
    const phone = { peerId: "p1", name: "phone" };
    const laptop = { peerId: "p2", name: "laptop" };
    // 100 cm: errors +4 +5 +6, one abort. 200 cm: errors +9 +10 +11. Bias grows 5 cm per m.
    const plan: [number, number | "low-confidence"][] = [
      [100, 4],
      [100, 5],
      [100, 6],
      [100, "low-confidence"],
      [200, 9],
      [200, 10],
      [200, 11],
    ];
    plan.forEach(([truth, v], i) => {
      const roundId = `r${i}`;
      for (const device of [phone, laptop]) {
        const outcome: GroundTruthRecord["outcome"] =
          v === "low-confidence"
            ? { status: "aborted", reason: v, peerId: null }
            : { status: "result", result: resultOf(roundId, "p1", "p2", truth + v) };
        write(
          record(
            roundId,
            device,
            truth,
            outcome,
            device === laptop ? { mic: { ...CLEAN_MIC, noiseSuppression: true } } : {},
          ),
        );
      }
    });

    const loaded = await loadRecords(dir);
    const a = analyze(loaded);
    expect(a.rounds).toBe(7);
    expect(a.pairs).toHaveLength(1);
    const pair = a.pairs[0];
    expect(pair?.pair).toBe("laptop ↔ phone");
    const [r100, r200] = pair?.rows ?? [];
    expect(r100?.rounds).toBe(4);
    expect(r100?.successes).toBe(3);
    expect(r100?.aborts).toEqual({ "low-confidence": 1 });
    expect(r100?.biasCm).toBeCloseTo(5);
    expect(r100?.stdCm).toBeCloseTo(1);
    expect(r100?.iqrCm).toBeCloseTo(1);
    expect(r200?.biasCm).toBeCloseTo(10);
    expect(pair?.slope?.cmPerM).toBeCloseTo(5);
    expect(pair?.slope?.interceptCm).toBeCloseTo(0);
    expect(a.micFlags).toEqual([{ device: "laptop", on: ["noiseSuppression"] }]);

    const text = formatAnalysis(a);
    expect(text).toContain("== laptop ↔ phone ==");
    expect(text).toContain("low-confidence×1");
    expect(text).toContain("+5.0 cm per m");
    expect(text).toContain("laptop: STILL ON: noiseSuppression");
  });
});

describe("reflection check", () => {
  test("flags a chosen peak that has a strong earlier peak and passes a direct pick", async () => {
    const sub = mkdtempSync(join(tmpdir(), "bb-refl-"));
    const dev = { peerId: "d1", name: "dev" };
    const at = 6000;
    const mk = (chirps: { delaySamples: number; gain: number }[]) =>
      synthesizeRecording({
        spec: DEFAULT_CHIRP_SPEC,
        sampleRate: SR,
        length: 24_000,
        chirps,
        noiseStd: 0.002,
      });
    const report = (chosen: number): Report => ({
      peerId: "d1",
      sampleRate: SR,
      detections: [{ emitterId: "d1", sampleIndex: chosen, confidence: 0.9 }],
    });
    const outcome = (r: Report): GroundTruthRecord["outcome"] => ({
      status: "result",
      result: resultOf("x", "d1", "d2", 100, [r]),
    });
    const cases = [
      // The direct sound (0.8) arrives 5 ms before a stronger reflection that was chosen.
      {
        id: "late",
        chirps: [
          { delaySamples: at - 240, gain: 0.8 },
          { delaySamples: at, gain: 1 },
        ],
        chosen: at,
      },
      // The direct sound is chosen; a later reflection follows. Nothing earlier.
      {
        id: "direct",
        chirps: [
          { delaySamples: at, gain: 1 },
          { delaySamples: at + 240, gain: 0.8 },
        ],
        chosen: at,
      },
      // A weak earlier echo (15%) is below the threshold.
      {
        id: "weak",
        chirps: [
          { delaySamples: at - 480, gain: 0.15 },
          { delaySamples: at, gain: 1 },
        ],
        chosen: at,
      },
    ];
    const saveDir = dir;
    for (const c of cases) {
      await writeWithWav(
        record(c.id, dev, 100, outcome(report(c.chosen)), { report: report(c.chosen) }),
        mk(c.chirps),
      );
    }
    const loaded = (await loadRecords(saveDir)).filter((l) =>
      cases.some((c) => c.id === l.record.roundId),
    );
    const checks = analyze(loaded).reflections;
    const by = (id: string) => checks.find((c) => c.roundId === id);
    expect(by("late")?.suspect).toBe(true);
    expect(by("late")?.earlier?.beforeMs).toBeCloseTo(5, 0);
    expect(by("late")?.earlier?.ratio).toBeGreaterThan(0.7);
    expect(by("late")?.earlier?.ratio).toBeLessThan(0.9);
    expect(by("direct")?.suspect).toBe(false);
    expect(by("weak")?.suspect).toBe(false);
    expect(by("weak")?.earlier?.ratio).toBeLessThan(0.3);
    expect(formatAnalysis(analyze(loaded))).toContain("LATER REFLECTION?");
    rmSync(sub, { recursive: true, force: true });
  });
});

describe("calibration over records", () => {
  test("recommends the true Self-offsets of 3 devices", async () => {
    const cal = mkdtempSync(join(tmpdir(), "bb-cal-"));
    const offsets: Record<string, number> = { a: 12, b: 7, c: 20 };
    const c = DEFAULT_SPEED_OF_SOUND;
    const ids = ["a", "b", "c"];
    let n = 0;
    for (const cm of [100, 250]) {
      for (let i = 0; i < 3; i++) {
        for (let j = i + 1; j < 3; j++) {
          const a = ids[i] as string;
          const b = ids[j] as string;
          const t = (m: number) => m / c;
          const tab = t(cm / 100 + 0.04); // every pair reads 4 cm long on top of the offsets
          const reports: Report[] = [
            {
              peerId: a,
              sampleRate: SR,
              detections: [
                {
                  emitterId: a,
                  sampleIndex: (0.1 + t((offsets[a] as number) / 100)) * SR,
                  confidence: 0.9,
                },
                { emitterId: b, sampleIndex: (0.6 + tab) * SR, confidence: 0.9 },
              ],
            },
            {
              peerId: b,
              sampleRate: SR,
              detections: [
                { emitterId: a, sampleIndex: (0.47 + tab) * SR, confidence: 0.9 },
                {
                  emitterId: b,
                  sampleIndex: (0.97 + t((offsets[b] as number) / 100)) * SR,
                  confidence: 0.9,
                },
              ],
            },
          ];
          const roundId = `c${n++}`;
          for (const id of [a, b]) {
            const rec = record(roundId, { peerId: id, name: id.toUpperCase() }, cm, {
              status: "result",
              result: resultOf(roundId, a, b, cm, reports),
            });
            writeFileSync(join(cal, `${roundId}-${id}.json`), JSON.stringify(rec));
          }
        }
      }
    }
    const result = analyze(await loadRecords(cal));
    rmSync(cal, { recursive: true, force: true });
    if (!result.calibration.ok) throw new Error(result.calibration.reason);
    // A constant 4 cm excess on every pair is absorbed as 4 cm less offset per device, with no residual.
    expect(result.calibration.selfOffsetsCm.A).toBeCloseTo(12 - 4, 2);
    expect(result.calibration.selfOffsetsCm.B).toBeCloseTo(7 - 4, 2);
    expect(result.calibration.selfOffsetsCm.C).toBeCloseTo(20 - 4, 2);
    expect(result.calibration.rmsCm).toBeLessThan(1e-3);
    expect(formatAnalysis(result)).toContain("recommended Self-offset per device");
  });
});
