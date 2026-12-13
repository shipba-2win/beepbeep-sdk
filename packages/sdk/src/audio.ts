import type { ChirpSpec } from "@beep-beep/protocol";

/**
 * The device's audio, injected into the client so Rounds can run without a browser.
 * The Web Audio implementation is a separate piece of work; tests use a simulated room.
 */
export interface AudioEngine {
  /**
   * Unlock playback and capture. Called from a user gesture. Resolves with the actual
   * sample rate of the audio context; recordings are delivered at that rate.
   */
  unlock(): Promise<{ sampleRate: number }>;
  /** Start capturing the microphone. Resolves once samples are being captured. */
  startRecording(): Promise<void>;
  /** Stop capturing and return every sample captured since `startRecording`, mono. */
  stopRecording(): Promise<Float32Array>;
  /** Play the Chirp of `spec` now. Resolves once playback has started. */
  playChirp(spec: ChirpSpec): Promise<void>;
}
