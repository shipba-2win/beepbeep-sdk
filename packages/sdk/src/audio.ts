import type { ChirpSpec } from "@beep-beep/protocol";
import type { Discontinuity } from "./mic-timeline";

/** A finished recording with what the engine knows about its quality. */
export interface RecordedAudio {
  /** Mono samples. */
  samples: Float32Array;
  /** Sample rate of `samples`; may differ from the AudioContext rate. */
  sampleRate: number;
  /** Where samples were found missing or repeated, in order. Empty for a clean recording. */
  discontinuities: Discontinuity[];
  /**
   * Largest signed deviation seen, in samples, between the capture clock and where the audio was
   * appended, even when within the tolerance. Shows how much timestamps really jitter.
   */
  maxDeviation?: number;
  /** How the audio was captured, for diagnostics. */
  path?: "track-processor" | "worklet";
}

/** A recording as engines may return it: bare samples at the unlock rate, or a {@link RecordedAudio}. */
export type Recording = Float32Array | RecordedAudio;

/** Normalise a {@link Recording}; bare samples are at `defaultRate` and have no discontinuities. */
export function normalizeRecording(recording: Recording, defaultRate: number): RecordedAudio {
  return recording instanceof Float32Array
    ? { samples: recording, sampleRate: defaultRate, discontinuities: [] }
    : recording;
}

/**
 * The device's audio, injected into the client so Rounds can run without a browser.
 * The Web Audio implementation is a separate piece of work; tests use a simulated room.
 */
export interface AudioEngine {
  /**
   * Unlock playback and capture. Called from a user gesture. Resolves with the sample rate
   * recordings are delivered at (the audio context's, unless the engine records at another rate).
   */
  unlock(): Promise<{ sampleRate: number }>;
  /** Start capturing the microphone. Resolves once samples are being captured. */
  startRecording(): Promise<void>;
  /**
   * Stop capturing and return every sample captured since `startRecording`, mono. Either bare
   * samples (at the `unlock()` rate, assumed gap-free) or a {@link RecordedAudio}.
   */
  stopRecording(): Promise<Recording>;
  /** Play the Chirp of `spec` now. Resolves once playback has started. */
  playChirp(spec: ChirpSpec): Promise<void>;
}
