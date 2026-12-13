import type { AudioEngine } from "../src/index";

/** Poll `check` until it returns a value (not undefined/false/null) or `timeoutMs` passes. */
export async function waitFor<T>(
  check: () => T | undefined | false | null,
  what: string,
  timeoutMs = 2000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value !== undefined && value !== false && value !== null) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

/**
 * An `AudioEngine` that unlocks but never finishes arming, for tests that don't care about
 * audio: a Round with such a Peer stays in `arming` until the server's timeout.
 */
export const stalledAudio = (sampleRate = 48_000): AudioEngine => ({
  unlock: async () => ({ sampleRate }),
  startRecording: () => new Promise<void>(() => {}),
  stopRecording: async () => new Float32Array(0),
  playChirp: async () => {},
});
