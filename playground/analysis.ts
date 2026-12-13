/**
 * Analysis of ground-truth records (see ground-truth-record.ts). Dev-only; `bun run analyze <dir>`
 * prints {@link formatAnalysis} of {@link analyze} over the records found in a folder.
 */
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { type CalibrationRound, generateChirp, solveSelfOffsets } from "@beep-beep/dsp";
import type { Report } from "@beep-beep/sdk";
import { type GroundTruthRecord, isGroundTruthRecord } from "./ground-truth-record";

export interface LoadedRecord {
  record: GroundTruthRecord;
  /** Recording samples; null when the record has no (readable) WAV. */
  samples: Float32Array | null;
  file: string;
}

/** Mono 32-bit float or 16-bit PCM WAV, as written by the playground. */
export function readWav(buf: ArrayBuffer): { samples: Float32Array; sampleRate: number } {
  const v = new DataView(buf);
  const sampleRate = v.getUint32(24, true);
  const format = v.getUint16(20, true);
  const bits = v.getUint16(34, true);
  if (format === 3 && bits === 32) return { samples: new Float32Array(buf.slice(44)), sampleRate };
  if (format === 1 && bits === 16) {
    const n = (buf.byteLength - 44) >> 1;
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) out[i] = v.getInt16(44 + 2 * i, true) / 32768;
    return { samples: out, sampleRate };
  }
  throw new Error(`unsupported WAV format ${format}/${bits} bit`);
}

/** Every ground-truth record under `dir` (searched recursively); other JSON files are skipped. */
export async function loadRecords(dir: string): Promise<LoadedRecord[]> {
  const out: LoadedRecord[] = [];
  const entries = readdirSync(dir, { recursive: true, encoding: "utf8" }).sort();
  for (const entry of entries) {
    if (!entry.endsWith(".json")) continue;
    const file = join(dir, entry);
    let parsed: unknown;
    try {
      parsed = await Bun.file(file).json();
    } catch {
      continue;
    }
    if (!isGroundTruthRecord(parsed)) continue;
    let samples: Float32Array | null = null;
    if (parsed.wav) {
      try {
        const wavPath = join(file, "..", parsed.wav);
        samples = readWav(await Bun.file(wavPath).arrayBuffer()).samples;
      } catch {
        samples = null;
      }
    }
    out.push({ record: parsed, samples, file });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Statistics
// ---------------------------------------------------------------------------

export function median(values: readonly number[]): number {
  return quantile(values, 0.5);
}

/** Linear-interpolated quantile, q in [0, 1]. NaN for an empty list. */
export function quantile(values: readonly number[], q: number): number {
  if (values.length === 0) return Number.NaN;
  const s = [...values].sort((a, b) => a - b);
  const pos = (s.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return (s[lo] as number) + ((s[hi] as number) - (s[lo] as number)) * (pos - lo);
}

/** Sample standard deviation (n − 1); 0 for fewer than two values. */
export function std(values: readonly number[]): number {
  if (values.length < 2) return 0;
  const mean = values.reduce((s, v) => s + v, 0) / values.length;
  return Math.sqrt(values.reduce((s, v) => s + (v - mean) ** 2, 0) / (values.length - 1));
}

function linearFit(xs: readonly number[], ys: readonly number[]) {
  const n = xs.length;
  const mx = xs.reduce((s, v) => s + v, 0) / n;
  const my = ys.reduce((s, v) => s + v, 0) / n;
  let sxx = 0;
  let sxy = 0;
  for (let i = 0; i < n; i++) {
    sxx += ((xs[i] as number) - mx) ** 2;
    sxy += ((xs[i] as number) - mx) * ((ys[i] as number) - my);
  }
  if (sxx === 0) return null;
  const slope = sxy / sxx;
  return { slope, intercept: my - slope * mx };
}

// ---------------------------------------------------------------------------
// Analysis
// ---------------------------------------------------------------------------

export interface DistanceRow {
  trueDistanceCm: number;
  rounds: number;
  successes: number;
  /** Abort reason → count. */
  aborts: Record<string, number>;
  /** Error (measured − true) of every successful Round, in cm. */
  errorsCm: number[];
  biasCm: number;
  stdCm: number;
  iqrCm: number;
}

export interface PairAnalysis {
  /** Device names, sorted, e.g. "pixel ↔ laptop". */
  pair: string;
  rows: DistanceRow[];
  /** Error vs true distance over all successful Rounds; null with fewer than 2 distances. */
  slope: { cmPerM: number; interceptCm: number; distances: number } | null;
}

export interface ReflectionCheck {
  device: string;
  roundId: string;
  /** Emitter name of the Detection. */
  emitter: string;
  /** Strongest earlier peak within the window: how long before the chosen one, and its relative height. */
  earlier: { beforeMs: number; ratio: number } | null;
  /** True when the earlier peak is at least `reflectionRatio` of the chosen one. */
  suspect: boolean;
}

export interface MicFlag {
  device: string;
  /** Names of the processing stages still on, or "unknown" when the engine reported nothing. */
  on: string[];
}

export interface Analysis {
  rounds: number;
  pairs: PairAnalysis[];
  reflections: ReflectionCheck[];
  micFlags: MicFlag[];
  calibration:
    | {
        ok: true;
        selfOffsetsCm: Record<string, number>;
        pairs: { pair: string; rounds: number; meanCm: number; rmsCm: number }[];
        rmsCm: number;
      }
    | { ok: false; reason: string };
  warnings: string[];
}

export interface AnalyzeOptions {
  /** Window before the chosen peak searched for an earlier peak, ms. Default 20. */
  windowMs?: number;
  /** Earlier/chosen height ratio from which the chosen peak counts as suspect. Default 0.5. */
  reflectionRatio?: number;
}

const pairName = (a: string, b: string) => (a < b ? `${a} ↔ ${b}` : `${b} ↔ ${a}`);

export function analyze(loaded: readonly LoadedRecord[], options: AnalyzeOptions = {}): Analysis {
  const warnings: string[] = [];
  const names = new Map<string, string>(); // peer id (per session) → device name
  const byRound = new Map<string, LoadedRecord[]>();
  for (const l of loaded) {
    names.set(`${l.record.sessionCode}/${l.record.device.peerId}`, l.record.device.name);
    const list = byRound.get(l.record.roundId) ?? [];
    list.push(l);
    byRound.set(l.record.roundId, list);
  }

  interface RoundInfo {
    roundId: string;
    pair: string;
    truth: number;
    error: number | null;
    abort: string | null;
    calibration: CalibrationRound | null;
  }
  const infos: RoundInfo[] = [];
  for (const [roundId, list] of byRound) {
    const first = (list[0] as LoadedRecord).record;
    const nameOf = (id: string) => names.get(`${first.sessionCode}/${id}`) ?? id;
    const truths = new Set(list.map((l) => l.record.trueDistanceCm));
    if (truths.size > 1) {
      warnings.push(
        `round ${roundId}: devices typed different distances (${[...truths].join(", ")} cm); using ${first.trueDistanceCm}`,
      );
    }
    const truth = first.trueDistanceCm;
    const outcome = first.outcome;
    if (outcome.status === "aborted") {
      const devices = [...new Set(list.map((l) => l.record.device.name))].sort();
      infos.push({
        roundId,
        pair:
          devices.length >= 2
            ? pairName(devices[0] as string, devices[1] as string)
            : `${devices[0]} ↔ ?`,
        truth,
        error: null,
        abort: outcome.reason,
        calibration: null,
      });
      continue;
    }
    const result = outcome.result;
    if (result.order.length !== 2) {
      warnings.push(
        `round ${roundId}: ${result.order.length} devices; only 2-device rounds have a single true distance, skipped`,
      );
      continue;
    }
    const [ida, idb] = result.order as [string, string];
    const [a, b] = [nameOf(ida), nameOf(idb)];
    const d = result.distances[0];
    const relabel = (r: Report): Report => ({
      ...r,
      peerId: nameOf(r.peerId),
      detections: r.detections.map((x) => ({ ...x, emitterId: nameOf(x.emitterId) })),
    });
    infos.push({
      roundId,
      pair: pairName(a, b),
      truth,
      error: d ? d.cm - truth : null,
      abort: null,
      calibration:
        a !== b ? { a, b, knownDistanceCm: truth, reports: result.reports.map(relabel) } : null,
    });
  }

  const pairs: PairAnalysis[] = [];
  for (const pair of [...new Set(infos.map((i) => i.pair))].sort()) {
    const mine = infos.filter((i) => i.pair === pair);
    const rows: DistanceRow[] = [];
    for (const dist of [...new Set(mine.map((i) => i.truth))].sort((x, y) => x - y)) {
      const at = mine.filter((i) => i.truth === dist);
      const errors = at.flatMap((i) => (i.error === null ? [] : [i.error]));
      const aborts: Record<string, number> = {};
      for (const i of at) if (i.abort) aborts[i.abort] = (aborts[i.abort] ?? 0) + 1;
      rows.push({
        trueDistanceCm: dist,
        rounds: at.length,
        successes: errors.length,
        aborts,
        errorsCm: errors,
        biasCm: median(errors),
        stdCm: std(errors),
        iqrCm: quantile(errors, 0.75) - quantile(errors, 0.25),
      });
    }
    const ok = mine.filter((i) => i.error !== null);
    const distances = new Set(ok.map((i) => i.truth)).size;
    const fit =
      distances >= 2
        ? linearFit(
            ok.map((i) => i.truth),
            ok.map((i) => i.error as number),
          )
        : null;
    pairs.push({
      pair,
      rows,
      slope: fit ? { cmPerM: fit.slope * 100, interceptCm: fit.intercept, distances } : null,
    });
  }

  const flags = new Map<string, Set<string>>();
  for (const { record } of loaded) {
    const set = flags.get(record.device.name) ?? new Set<string>();
    flags.set(record.device.name, set);
    if (!record.mic) set.add("unknown");
    else {
      if (record.mic.echoCancellation) set.add("echoCancellation");
      if (record.mic.noiseSuppression) set.add("noiseSuppression");
      if (record.mic.autoGainControl) set.add("autoGainControl");
    }
  }
  const micFlags = [...flags]
    .filter(([, on]) => on.size > 0)
    .map(([device, on]) => ({ device, on: [...on].sort() }))
    .sort((x, y) => x.device.localeCompare(y.device));

  const reflections = loaded.flatMap((l) => checkReflections(l, names, options));

  const calRounds = infos.flatMap((i) => (i.calibration ? [i.calibration] : []));
  let calibration: Analysis["calibration"];
  if (calRounds.length === 0) calibration = { ok: false, reason: "no successful 2-device Rounds" };
  else {
    const solved = solveSelfOffsets({ rounds: calRounds });
    calibration = solved.ok
      ? {
          ok: true,
          selfOffsetsCm: solved.value.selfOffsetsCm,
          pairs: solved.value.pairs.map((p) => ({
            pair: pairName(p.a, p.b),
            rounds: p.rounds,
            meanCm: p.meanCm,
            rmsCm: p.rmsCm,
          })),
          rmsCm: solved.value.rmsCm,
        }
      : {
          ok: false,
          reason:
            solved.error.kind === "underdetermined"
              ? "underdetermined: needs successful Rounds between at least 3 devices (e.g. A-B, B-C and A-C)"
              : JSON.stringify(solved.error),
        };
  }

  return { rounds: byRound.size, pairs, reflections, micFlags, calibration, warnings };
}

/**
 * For each Detection in the record's Report, look for an earlier matched-filter peak within
 * `windowMs` before the chosen one. A peak at a large fraction of the chosen one means the chosen
 * peak may be a later reflection.
 */
function checkReflections(
  { record, samples }: LoadedRecord,
  names: Map<string, string>,
  options: AnalyzeOptions,
): ReflectionCheck[] {
  if (!samples || !record.report) return [];
  const windowMs = options.windowMs ?? 20;
  const threshold = options.reflectionRatio ?? 0.5;
  const sr = record.sampleRate;
  const template = generateChirp(record.chirp, sr);
  const window = Math.round((windowMs / 1000) * sr);
  const guard = Math.round(0.001 * sr); // skip the main lobe of the chosen peak itself
  const corr = (lag: number): number => {
    if (lag < 0 || lag + template.length > samples.length) return 0;
    let s = 0;
    for (let k = 0; k < template.length; k++)
      s += (samples[lag + k] as number) * (template[k] as number);
    return Math.abs(s);
  };

  const out: ReflectionCheck[] = [];
  for (const det of record.report.detections) {
    const chosen = Math.round(det.sampleIndex);
    let chosenPeak = 0;
    for (let l = chosen - 2; l <= chosen + 2; l++) chosenPeak = Math.max(chosenPeak, corr(l));
    const emitter = names.get(`${record.sessionCode}/${det.emitterId}`) ?? det.emitterId;
    let best: { lag: number; value: number } | null = null;
    if (chosenPeak > 0) {
      const lo = Math.max(0, chosen - window);
      const values: number[] = [];
      for (let l = lo; l <= chosen - guard; l++) values.push(corr(l));
      for (let i = 1; i < values.length - 1; i++) {
        const v = values[i] as number;
        if (
          v >= (values[i - 1] as number) &&
          v >= (values[i + 1] as number) &&
          (!best || v > best.value)
        ) {
          best = { lag: lo + i, value: v };
        }
      }
    }
    const ratio = best && chosenPeak > 0 ? best.value / chosenPeak : 0;
    out.push({
      device: record.device.name,
      roundId: record.roundId,
      emitter,
      earlier: best ? { beforeMs: ((chosen - best.lag) / sr) * 1000, ratio } : null,
      suspect: ratio >= threshold,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

const f = (v: number, digits = 1) => (Number.isFinite(v) ? v.toFixed(digits) : "-");
const signed = (v: number, digits = 1) =>
  Number.isFinite(v) ? `${v >= 0 ? "+" : ""}${v.toFixed(digits)}` : "-";

export function formatAnalysis(a: Analysis): string {
  const lines: string[] = [];
  lines.push(`Rounds: ${a.rounds}`);
  for (const w of a.warnings) lines.push(`warning: ${w}`);

  for (const p of a.pairs) {
    lines.push("", `== ${p.pair} ==`);
    lines.push("true cm  rounds  ok     bias cm  std cm  IQR cm  aborts");
    for (const r of p.rows) {
      const aborts =
        Object.entries(r.aborts)
          .map(([k, n]) => `${k}×${n}`)
          .join(", ") || "-";
      lines.push(
        [
          f(r.trueDistanceCm, 0).padEnd(8),
          String(r.rounds).padEnd(7),
          `${Math.round((100 * r.successes) / r.rounds)}%`.padEnd(6),
          signed(r.biasCm).padEnd(8),
          f(r.stdCm).padEnd(7),
          f(r.iqrCm).padEnd(7),
          aborts,
        ].join(" "),
      );
    }
    lines.push(
      p.slope
        ? `error vs distance: ${signed(p.slope.cmPerM)} cm per m (intercept ${signed(p.slope.interceptCm)} cm, ${p.slope.distances} distances)${Math.abs(p.slope.cmPerM) > 2 ? "  <- grows with distance: reflections or a scale error" : ""}`
        : "error vs distance: needs at least 2 distances",
    );
  }

  lines.push("", "== Chosen peak: direct sound or later reflection? ==");
  if (a.reflections.length === 0) lines.push("no recordings with a Report to check");
  else {
    const suspects = a.reflections.filter((r) => r.suspect);
    lines.push(
      `${suspects.length} of ${a.reflections.length} chosen peaks have an earlier peak at >= threshold within the window`,
    );
    for (const r of a.reflections) {
      const detail = r.earlier
        ? `earlier peak ${f(r.earlier.beforeMs)} ms before at ${f(r.earlier.ratio * 100, 0)}% of the chosen one`
        : "no earlier peak";
      lines.push(
        `  ${r.device} round ${r.roundId} chirp of ${r.emitter}: ${r.suspect ? "LATER REFLECTION?" : "direct"} (${detail})`,
      );
    }
  }

  lines.push("", "== Microphone processing ==");
  if (a.micFlags.length === 0)
    lines.push("all devices report echo cancellation, noise suppression and auto gain off");
  for (const m of a.micFlags)
    lines.push(
      `${m.device}: ${m.on.includes("unknown") ? "mic settings not reported" : `STILL ON: ${m.on.join(", ")}`}`,
    );

  lines.push("", "== Calibration (least squares over all Rounds) ==");
  if (!a.calibration.ok) lines.push(a.calibration.reason);
  else {
    lines.push("recommended Self-offset per device:");
    for (const [id, cm] of Object.entries(a.calibration.selfOffsetsCm).sort()) {
      lines.push(
        `  ${id}: ${f(cm)} cm${cm < 0 ? "  (negative: noise or a per-pair error; protocol needs 0-200)" : ""}`,
      );
    }
    lines.push("residual bias per pair (true − fitted; ~0 means a per-device offset is enough):");
    for (const p of a.calibration.pairs)
      lines.push(
        `  ${p.pair}: mean ${signed(p.meanCm)} cm, rms ${f(p.rmsCm)} cm (${p.rounds} rounds)`,
      );
    lines.push(`overall rms ${f(a.calibration.rmsCm)} cm`);
  }
  return lines.join("\n");
}
