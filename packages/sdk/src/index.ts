export * from "@beep-beep/protocol";
export type { AudioEngine } from "./audio";
export { type BeepBeepClientDependencies, createBeepBeepClient } from "./client";
export {
  createDistanceTracker,
  type DistanceTracker,
  type DistanceTrackerEvents,
  type DistanceTrackerOptions,
  type PairTrack,
} from "./distance-tracker";
export {
  createMockClient,
  type MockBeepBeepClient,
  type MockClientOptions,
  type MockControls,
} from "./mock";
export {
  MAX_REPEATS,
  type MeasureOptions,
  type RepeatedMeasureResult,
} from "./repeat";
export type { WebSocketConstructor } from "./transport";
export * from "./types";
export {
  createWebAudioEngine,
  type WebAudioEngineOptions,
  webAudioEngine,
} from "./web-audio-engine";
