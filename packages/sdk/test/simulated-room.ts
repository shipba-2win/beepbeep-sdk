import { synthesizeRecording } from "@beep-beep/dsp";
import type { ChirpSpec } from "@beep-beep/protocol";
import type { AudioEngine, RecordedAudio } from "../src/index";

export interface SimulatedDeviceOptions {
  /** Where the device sits in the room, in cm. */
  position: { x: number; y: number };
  /** Sample rate of this device's audio context. Default 48000. */
  sampleRate?: number;
  /** Distance between this device's speaker and microphone, in cm. Default 0. */
  selfOffsetCm?: number;
  /** White noise standard deviation on this device's recording. Default 0.02. */
  noiseStd?: number;
  /** A muted device plays nothing, so nobody hears its Chirp. Can be changed between Rounds. */
  muted?: boolean;
  /** A deaf device records only its own Chirp, like a mic that can't pick up the band. Can be changed between Rounds. */
  deaf?: boolean;
  /**
   * Called with the 0-based number of each recording this device makes. Returns extra path cm to
   * add to every Chirp it hears from other devices in that recording: a reflection picked instead
   * of the direct path. A pair's distance then grows by half of it. Default none.
   */
  reflectionCm?: (recording: number) => number;
  /** Called with the 0-based number of each Chirp this device plays; true plays nothing. */
  mutedWhen?: (chirp: number) => boolean;
  /**
   * Called with the 0-based number of each recording. When it returns a number, the recording
   * comes back with a discontinuity of that many missing samples placed between the earliest and
   * latest Chirp it holds ("between"), or after the latest ("after"). The audio is not altered.
   */
  dropSamples?: (recording: number) => { samples: number; where: "between" | "after" } | null;
}

interface Emission {
  device: SimulatedDevice;
  /** `performance.now()` in ms. Only differences matter: the BeepBeep formula cancels the rest. */
  at: number;
}

/**
 * A room of devices at known positions. Each device is an `AudioEngine`. When a device stops
 * recording, its recording is synthesized with dsp's `synthesizeRecording`: every Chirp played
 * since it started arrives after (playback time + distance / speed of sound), measured in the
 * recording device's own samples.
 */
export class SimulatedRoom {
  private readonly emissions: Emission[] = [];
  private seed = 1;
  /** Chirp Spec of the latest Chirp played; every Peer in a Session plays the same one. */
  spec: ChirpSpec = DEFAULT;

  constructor(readonly speedOfSound = 343) {}

  device(options: SimulatedDeviceOptions): SimulatedDevice {
    return new SimulatedDevice(this, options, this.seed++, this.emissions);
  }
}

export class SimulatedDevice implements AudioEngine {
  private startedAt: number | null = null;
  muted: boolean;
  deaf: boolean;
  /** Devices whose Chirps this device can't hear (in addition to all, while `deaf`). */
  readonly deafTo = new Set<SimulatedDevice>();
  private recordings = 0;
  private chirps = 0;

  constructor(
    private readonly room: SimulatedRoom,
    private readonly options: SimulatedDeviceOptions,
    private readonly seed: number,
    private readonly emissions: Emission[],
  ) {
    this.muted = options.muted ?? false;
    this.deaf = options.deaf ?? false;
  }

  get sampleRate(): number {
    return this.options.sampleRate ?? 48_000;
  }

  get selfOffsetCm(): number {
    return this.options.selfOffsetCm ?? 0;
  }

  async unlock() {
    return { sampleRate: this.sampleRate };
  }

  async startRecording() {
    this.startedAt = performance.now();
  }

  async playChirp(spec: ChirpSpec) {
    this.room.spec = spec;
    const muted = this.muted || (this.options.mutedWhen?.(this.chirps++) ?? false);
    if (!muted) this.emissions.push({ device: this, at: performance.now() });
  }

  async stopRecording(): Promise<RecordedAudio> {
    const startedAt = this.startedAt;
    if (startedAt === null) throw new Error("Not recording");
    this.startedAt = null;
    const stoppedAt = performance.now();
    const rate = this.sampleRate;
    const recordingNumber = this.recordings++;
    const reflectionCm = this.options.reflectionCm?.(recordingNumber) ?? 0;
    const chirps = this.emissions
      .filter((e) => e.at >= startedAt && e.at <= stoppedAt)
      .filter((e) => e.device === this || !(this.deaf || this.deafTo.has(e.device)))
      .map((e) => {
        const cm =
          e.device === this ? this.selfOffsetCm : distanceCm(e.device, this) + reflectionCm;
        const seconds = (e.at - startedAt) / 1000 + cm / 100 / this.room.speedOfSound;
        return { delaySamples: seconds * rate, gain: 1 / (1 + cm / 100) };
      });
    const length = Math.floor(((stoppedAt - startedAt) / 1000) * rate);
    const samples = synthesizeRecording({
      spec: this.room.spec,
      sampleRate: rate,
      length,
      chirps,
      noiseStd: this.options.noiseStd ?? 0.02,
      seed: this.seed,
    });
    const delays = chirps.map((c) => c.delaySamples);
    const drop = this.options.dropSamples?.(recordingNumber);
    const discontinuities = [];
    if (drop && delays.length > 0) {
      const first = Math.min(...delays);
      const last = Math.max(...delays);
      const atSample = Math.floor(
        drop.where === "between" ? (first + last) / 2 : (last + length) / 2,
      );
      discontinuities.push({ atSample, samples: drop.samples });
    }
    return { samples, sampleRate: rate, discontinuities };
  }

  get position() {
    return this.options.position;
  }
}

const DEFAULT: ChirpSpec = { f0Hz: 2000, f1Hz: 6000, durationMs: 50, fadeMs: 5 };

function distanceCm(a: SimulatedDevice, b: SimulatedDevice): number {
  return Math.hypot(a.position.x - b.position.x, a.position.y - b.position.y);
}
