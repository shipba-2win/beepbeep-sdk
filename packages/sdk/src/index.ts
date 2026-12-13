export type { DetectOptions } from "@beep-beep/dsp";
export * from "@beep-beep/protocol";
export { type AudioEngine, normalizeRecording, type RecordedAudio, type Recording } from "./audio";
export { type BeepBeepClientDependencies, createBeepBeepClient } from "./client";
export {
  createDistanceTracker,
  type DistanceTracker,
  type DistanceTrackerEvents,
  type DistanceTrackerOptions,
  type PairTrack,
} from "./distance-tracker";
export type { Discontinuity } from "./mic-timeline";
export {
  createMockClient,
  type MockBeepBeepClient,
  type MockClientOptions,
  type MockControls,
} from "./mock";
export { applyPairBias, type PairBiasTable, pairBiasKey } from "./pair-bias";
export {
  MAX_REPEATS,
  type MeasureOptions,
  type RepeatedMeasureResult,
} from "./repeat";
export type { WebSocketConstructor } from "./transport";
export * from "./types";
export {
  createWebAudioEngine,
  type MicSettings,
  type WebAudioEngine,
  type WebAudioEngineOptions,
  type WebAudioUnlockResult,
  webAudioEngine,
} from "./web-audio-engine";
