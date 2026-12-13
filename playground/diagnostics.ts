import { detectChirps, generateChirp } from "@beep-beep/dsp";
import {
  type AudioEngine,
  type ChirpSpec,
  type Discontinuity,
  type MicSettings,
  normalizeRecording,
} from "@beep-beep/sdk";

/** What one device heard in one Round, as computed in the browser. */
export interface RecordingSummary {
  seconds: number;
  sampleRate: number;
  peakDbfs: number;
  rmsDbfs: number;
  /** Strongest Chirps found, as the SDK would report them. */
  hits: { atMs: number; confidence: number }[];
}

/** How a recording was captured, and where the engine found samples missing or repeated. */
export interface CaptureInfo {
  /** `track-processor` (mic timestamps) or `worklet`; `unknown` for engines that don't say. */
  path: "track-processor" | "worklet" | "unknown";
  /** `samples` > 0: missing, < 0: repeated. */
  discontinuities: Discontinuity[];
  /** Largest signed timestamp deviation in samples, even when under the tolerance. */
  maxDeviation: number | null;
}

/**
 * Wrap an AudioEngine so every finished recording is handed to `onRecording`. The SDK client
 * uses the wrapper exactly like the original engine.
 */
export function withRecordingTap(
  engine: AudioEngine,
  onRecording: (samples: Float32Array, sampleRate: number, capture: CaptureInfo) => void,
  onUnlock?: (micSettings: MicSettings | null) => void,
): AudioEngine {
  let sampleRate = 0;
  return {
    async unlock() {
      const result = await engine.unlock();
      sampleRate = result.sampleRate;
      // Only the Web Audio engine reports mic settings; other engines resolve without them.
      onUnlock?.((result as { micSettings?: MicSettings }).micSettings ?? null);
      return result;
    },
    startRecording: () => engine.startRecording(),
    async stopRecording() {
      const raw = await engine.stopRecording();
      const recorded = normalizeRecording(raw, sampleRate);
      try {
        onRecording(recorded.samples, recorded.sampleRate, {
          path: recorded.path ?? "unknown",
          discontinuities: recorded.discontinuities,
          maxDeviation: recorded.maxDeviation ?? null,
        });
      } catch (err) {
        console.error("recording tap failed", err);
      }
      return raw;
    },
    playChirp: (spec) => engine.playChirp(spec),
  };
}

export function summarise(
  samples: Float32Array,
  sampleRate: number,
  chirp: ChirpSpec,
  count: number,
): RecordingSummary {
  let peak = 0;
  let sum = 0;
  for (const s of samples) {
    peak = Math.max(peak, Math.abs(s));
    sum += s * s;
  }
  const db = (x: number) => Math.round(20 * Math.log10(Math.max(x, 1e-9)) * 10) / 10;
  const hits = detectChirps(samples, generateChirp(chirp, sampleRate), count).map((h) => ({
    atMs: Math.round((h.sampleIndex / sampleRate) * 1000 * 10) / 10,
    confidence: Math.round(h.confidence * 1000) / 1000,
  }));
  return {
    seconds: Math.round((samples.length / sampleRate) * 1000) / 1000,
    sampleRate,
    peakDbfs: db(peak),
    rmsDbfs: db(Math.sqrt(sum / Math.max(1, samples.length))),
    hits,
  };
}

/** 32-bit float mono WAV. */
export function toWav(samples: Float32Array, sampleRate: number): Blob {
  const header = new ArrayBuffer(44);
  const v = new DataView(header);
  const text = (at: number, s: string) => {
    for (let i = 0; i < s.length; i++) v.setUint8(at + i, s.charCodeAt(i));
  };
  const bytes = samples.length * 4;
  text(0, "RIFF");
  v.setUint32(4, 36 + bytes, true);
  text(8, "WAVE");
  text(12, "fmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 3, true); // IEEE float
  v.setUint16(22, 1, true);
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * 4, true);
  v.setUint16(32, 4, true);
  v.setUint16(34, 32, true);
  text(36, "data");
  v.setUint32(40, bytes, true);
  return new Blob([header, new Float32Array(samples)], { type: "audio/wav" });
}
