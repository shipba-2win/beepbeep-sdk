import { generateChirp } from "@beep-beep/dsp";
import type { ChirpSpec } from "@beep-beep/protocol";
import type { AudioEngine, RecordedAudio } from "./audio";
import { type AudioDataLike, audioDataToFloat32, MicTimeline, WorkletClock } from "./mic-timeline";
import { RingBuffer } from "./ring-buffer";
import { BeepBeepError } from "./types";
import { CAPTURE_PROCESSOR_NAME, CAPTURE_WORKLET_SOURCE } from "./worklet-source";

export interface WebAudioEngineOptions {
  /** Longest recording kept, in seconds. Older samples are dropped. Default 30. */
  maxRecordingSeconds?: number;
  /** How long `startRecording` waits for the first samples, in ms. Default 2000. */
  startTimeoutMs?: number;
}

/**
 * Microphone settings the browser actually applied (`MediaStreamTrack.getSettings()`). A field
 * is undefined when the browser doesn't report it. Useful to check that echo cancellation, noise
 * suppression and auto gain are really off.
 */
export interface MicSettings {
  echoCancellation?: boolean;
  noiseSuppression?: boolean;
  autoGainControl?: boolean;
  sampleRate?: number;
  channelCount?: number;
}

/** What {@link WebAudioEngine.unlock} resolves with: an `AudioEngine` result plus the mic settings. */
export interface WebAudioUnlockResult {
  sampleRate: number;
  micSettings: MicSettings;
}

/** The Web Audio engine: an `AudioEngine` whose `unlock()` also reports the mic settings. */
export interface WebAudioEngine extends AudioEngine {
  unlock(): Promise<WebAudioUnlockResult>;
}

/** The part of `MediaStreamTrackProcessor` (WebCodecs, Chrome) this engine uses. */
interface TrackProcessorConstructor {
  new (init: {
    track: MediaStreamTrack;
  }): {
    readable: ReadableStream<AudioDataLike & { close(): void }>;
  };
}

/**
 * Capture and playback through Web Audio. Where `MediaStreamTrackProcessor` exists (Chrome), the
 * microphone is read from it directly and every frame is placed by its own timestamp, so dropped
 * samples are detected. Elsewhere it goes through an AudioWorklet, where only a coarser check is
 * possible.
 *
 * Browser only; nothing runs until `unlock()`.
 */
export function createWebAudioEngine(options: WebAudioEngineOptions = {}): WebAudioEngine {
  const maxSeconds = options.maxRecordingSeconds ?? 30;
  const startTimeoutMs = options.startTimeoutMs ?? 2000;

  let ctx: AudioContext | null = null;
  let ring: RingBuffer | null = null;
  let node: AudioWorkletNode | null = null;
  let recording = false;
  let onFirstChunk: (() => void) | null = null;
  let unlocking: Promise<WebAudioUnlockResult> | null = null;
  /** Worklet path: compares delivered frames with context time. */
  let clock = new WorkletClock();
  /** Track-processor path: places frames by microphone timestamp. */
  let timeline = new MicTimeline();
  let usingTrackProcessor = false;
  let recordingRate = 0;

  async function setUp(): Promise<WebAudioUnlockResult> {
    const g = globalThis as { AudioContext?: typeof AudioContext; webkitAudioContext?: unknown };
    const Ctor = g.AudioContext ?? (g.webkitAudioContext as typeof AudioContext | undefined);
    if (!Ctor) throw new BeepBeepError("internal", "Web Audio is not available");
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new BeepBeepError(
        "internal",
        "Microphone access is not available (is the page served over HTTPS?)",
      );
    }
    // iOS Safari mutes Web Audio in silent mode and ducks it while the mic records, unless the
    // page asks for a play-and-record session (Safari 16.4+). Elsewhere this API is missing.
    const audioSession = (navigator as { audioSession?: { type: string } }).audioSession;
    if (audioSession) {
      try {
        audioSession.type = "play-and-record";
      } catch {
        // Unsupported value: keep the browser's default session.
      }
    }
    // Create and resume the context first: both must happen synchronously inside the gesture.
    const context = new Ctor();
    const resumed = context.resume();
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
          channelCount: 1,
        },
      });
      await resumed;
      const url = URL.createObjectURL(
        new Blob([CAPTURE_WORKLET_SOURCE], { type: "text/javascript" }),
      );
      try {
        await context.audioWorklet.addModule(url);
      } finally {
        URL.revokeObjectURL(url);
      }
    } catch (err) {
      void context.close().catch(() => {});
      throw new BeepBeepError("internal", `Could not unlock audio: ${describe(err)}`);
    }

    const buffer = new RingBuffer(Math.ceil(maxSeconds * context.sampleRate));
    const capture = new AudioWorkletNode(context, CAPTURE_PROCESSOR_NAME, {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      channelCount: 1,
      channelCountMode: "explicit",
    });
    capture.port.onmessage = (event: MessageEvent<{ frame: number; samples: Float32Array }>) => {
      if (!recording || usingTrackProcessor) return;
      clock.push(event.data.frame, event.data.samples.length);
      buffer.write(event.data.samples);
      const first = onFirstChunk;
      onFirstChunk = null;
      first?.();
    };
    ctx = context;
    ring = buffer;
    node = capture;

    const track = stream.getAudioTracks()[0];
    const Processor = (globalThis as { MediaStreamTrackProcessor?: TrackProcessorConstructor })
      .MediaStreamTrackProcessor;
    let rate = context.sampleRate;
    if (track && Processor && startTrackReader(new Processor({ track }))) {
      usingTrackProcessor = true;
      // The mic's own rate, which the recording is delivered at, may differ from the context's.
      rate = track.getSettings().sampleRate ?? rate;
    } else {
      // Some browsers only pull audio through nodes that reach the destination; mute the output.
      const mute = context.createGain();
      mute.gain.value = 0;
      context.createMediaStreamSource(stream).connect(capture);
      capture.connect(mute).connect(context.destination);
    }
    recordingRate = rate;
    return { sampleRate: rate, micSettings: readMicSettings(stream) };
  }

  /** Read frames for as long as the page lives; they only count while recording. */
  function startTrackReader(processor: InstanceType<TrackProcessorConstructor>): boolean {
    let reader: ReadableStreamDefaultReader<AudioDataLike & { close(): void }>;
    try {
      reader = processor.readable.getReader();
    } catch {
      return false;
    }
    void (async () => {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        try {
          if (recording) {
            timeline.push({
              timestampUs: value.timestamp,
              sampleRate: value.sampleRate,
              samples: audioDataToFloat32(value),
            });
            const first = onFirstChunk;
            onFirstChunk = null;
            first?.();
          }
        } finally {
          value.close();
        }
      }
    })().catch(() => {});
    return true;
  }

  function ready(): { ctx: AudioContext; ring: RingBuffer; node: AudioWorkletNode } {
    if (!ctx || !ring || !node) {
      throw new BeepBeepError("internal", "Call unlockAudio() before recording or playing");
    }
    return { ctx, ring, node };
  }

  return {
    unlock() {
      if (!unlocking) {
        unlocking = setUp().catch((err) => {
          unlocking = null; // allow a retry from a new gesture
          throw err;
        });
      }
      return unlocking;
    },

    async startRecording() {
      const { ctx: context, ring: buffer, node: capture } = ready();
      if (context.state !== "running") await context.resume();
      buffer.clear();
      clock = new WorkletClock();
      timeline = new MicTimeline({
        maxSamples: Math.ceil(maxSeconds * (recordingRate || context.sampleRate)),
      });
      const firstSamples = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          onFirstChunk = null;
          reject(new BeepBeepError("internal", "Microphone produced no samples"));
        }, startTimeoutMs);
        onFirstChunk = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      recording = true;
      capture.port.postMessage({ active: true });
      try {
        await firstSamples;
      } catch (err) {
        recording = false;
        capture.port.postMessage({ active: false });
        throw err;
      }
    },

    async stopRecording(): Promise<RecordedAudio> {
      const { ctx: context, ring: buffer, node: capture } = ready();
      capture.port.postMessage({ active: false });
      recording = false;
      onFirstChunk = null;
      if (usingTrackProcessor) {
        const result = timeline.finish();
        return { ...result, path: "track-processor" };
      }
      const samples = buffer.read();
      // The ring keeps only the newest samples; positions are relative to what is returned.
      const dropped = clock.length - samples.length;
      const discontinuities = clock
        .discontinuities()
        .map((d) => ({ ...d, atSample: d.atSample - dropped }))
        .filter((d) => d.atSample >= 0);
      buffer.clear();
      return {
        samples,
        sampleRate: context.sampleRate,
        discontinuities,
        maxDeviation: clock.maxDeviation,
        path: "worklet",
      };
    },

    async playChirp(spec: ChirpSpec) {
      const { ctx: context } = ready();
      const samples = generateChirp(spec, context.sampleRate);
      const audioBuffer = context.createBuffer(1, samples.length, context.sampleRate);
      audioBuffer.copyToChannel(new Float32Array(samples), 0);
      const source = context.createBufferSource();
      source.buffer = audioBuffer;
      source.connect(context.destination);
      source.start();
    },
  };
}

function readMicSettings(stream: MediaStream): MicSettings {
  const s = stream.getAudioTracks()[0]?.getSettings() ?? {};
  const out: MicSettings = {};
  // Chrome may report echoCancellation as a string ("all", "remote-only", "none").
  const echo = s.echoCancellation as boolean | string | undefined;
  if (echo !== undefined) out.echoCancellation = echo !== false && echo !== "none";
  if (s.noiseSuppression !== undefined) out.noiseSuppression = s.noiseSuppression;
  if (s.autoGainControl !== undefined) out.autoGainControl = s.autoGainControl;
  if (s.sampleRate !== undefined) out.sampleRate = s.sampleRate;
  if (s.channelCount !== undefined) out.channelCount = s.channelCount;
  return out;
}

function describe(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${err.message}` : String(err);
}

/** Default engine of the client. */
export const webAudioEngine: WebAudioEngine = createWebAudioEngine();
