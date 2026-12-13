/**
 * Placing captured audio on the microphone's own timeline, and noticing where samples went
 * missing or were repeated. Pure logic (no browser APIs) so it can be tested with plain frames.
 */

/** A point in a recording where samples are missing or repeated. */
export interface Discontinuity {
  /** Position in the returned samples where the break happens. */
  atSample: number;
  /** Positive: that many samples are missing. Negative: that many samples were repeated. */
  samples: number;
}

/** One block of mono audio with the microphone-clock time of its first sample. */
export interface MicFrame {
  /** Microseconds, on the microphone's clock (`AudioData.timestamp`). */
  timestampUs: number;
  sampleRate: number;
  samples: Float32Array;
}

export interface TimelineResult {
  samples: Float32Array;
  sampleRate: number;
  discontinuities: Discontinuity[];
  /**
   * Largest signed gap seen, in samples, between where a frame's timestamp says it starts and
   * where it was appended (positive: later than appended), even when within the tolerance.
   */
  maxDeviation: number;
}

/** Default tolerance in samples (0.67 ms at 48 kHz): about half of the 64-sample, 22.9 cm step. */
export const DEFAULT_TOLERANCE_SAMPLES = 32;

export interface MicTimelineOptions {
  /** Frames that would grow the recording past this are cut off. Default unlimited. */
  maxSamples?: number;
  /** Largest drift, in samples, between timestamps and appended position that is not a discontinuity. Default 32. */
  toleranceSamples?: number;
}

/**
 * Builds a recording from frames, each placed where its timestamp says. The drift is how far the
 * frame's timestamp position is from where appending it would put it, measured from the first
 * frame, so several small jumps in one direction add up. A frame whose drift is within the
 * tolerance is simply appended (timestamps jitter by a few samples). Any other frame is a
 * discontinuity: after a gap the missing span stays zero-filled, after an overlap the repeated
 * span is overwritten, so later samples keep their true position on the microphone clock.
 */
export class MicTimeline {
  private data = new Float32Array(0);
  private originUs = 0;
  private rate = 0;
  /** Position just after the last placed frame. */
  private end = 0;
  /** Number of samples in the recording (the highest position written). */
  private length = 0;
  private started = false;
  private maxDeviation = 0;
  private readonly found: Discontinuity[] = [];
  private readonly maxSamples: number;
  private readonly tolerance: number;

  constructor(options: MicTimelineOptions = {}) {
    this.maxSamples = options.maxSamples ?? Number.POSITIVE_INFINITY;
    this.tolerance = options.toleranceSamples ?? DEFAULT_TOLERANCE_SAMPLES;
  }

  get sampleRate(): number {
    return this.rate;
  }

  push(frame: MicFrame): void {
    const n = frame.samples.length;
    if (n === 0 || frame.sampleRate <= 0) return;
    let position: number;
    if (!this.started) {
      this.started = true;
      this.originUs = frame.timestampUs;
      this.rate = frame.sampleRate;
      position = 0;
    } else {
      const predicted = ((frame.timestampUs - this.originUs) * this.rate) / 1e6;
      const drift = predicted - this.end;
      if (Math.abs(drift) > Math.abs(this.maxDeviation)) this.maxDeviation = drift;
      if (Math.abs(drift) > this.tolerance) {
        this.found.push({ atSample: this.end, samples: Math.round(drift) });
        position = Math.round(predicted);
      } else {
        position = this.end;
      }
    }
    const skip = Math.max(0, -position);
    const start = position + skip;
    const count = Math.min(n - skip, this.maxSamples - start);
    if (count <= 0) {
      this.end = Math.max(0, position + n);
      return;
    }
    this.reserve(start + count);
    this.data.set(frame.samples.subarray(skip, skip + count), start);
    this.end = position + n;
    this.length = Math.max(this.length, start + count);
  }

  finish(): TimelineResult {
    return {
      samples: this.data.slice(0, this.length),
      sampleRate: this.rate,
      discontinuities: this.found.map((d) => ({ ...d })),
      maxDeviation: Math.round(this.maxDeviation * 100) / 100,
    };
  }

  private reserve(size: number): void {
    if (size <= this.data.length) return;
    const grown = new Float32Array(Math.max(size, Math.ceil(this.data.length * 1.5), 1 << 16));
    grown.set(this.data);
    this.data = grown;
  }
}

/**
 * Cheap check for the worklet path, which has no microphone timestamps: compares the frames the
 * worklet delivered with the AudioContext frames that passed (`currentFrame` inside the worklet).
 * Each time they drift apart (accumulated) by more than the tolerance it records a discontinuity and carries on
 * from the new offset. It stores no audio.
 */
export class WorkletClock {
  private firstFrame = 0;
  private delivered = 0;
  private skew = 0;
  private started = false;
  private maxDev = 0;
  private readonly found: Discontinuity[] = [];

  /** @param toleranceSamples Drift in frames that is not a discontinuity. Default 32. */
  constructor(private readonly toleranceSamples = DEFAULT_TOLERANCE_SAMPLES) {}

  /** Largest signed drift seen, in frames, even when within the tolerance. */
  get maxDeviation(): number {
    return this.maxDev;
  }

  /** Frames delivered so far. */
  get length(): number {
    return this.delivered;
  }

  /** @param contextFrame The context's frame counter when this block was rendered. */
  push(contextFrame: number, length: number): void {
    if (!this.started) {
      this.started = true;
      this.firstFrame = contextFrame;
    }
    const diff = contextFrame - this.firstFrame - this.delivered - this.skew;
    if (Math.abs(diff) > Math.abs(this.maxDev)) this.maxDev = diff;
    if (Math.abs(diff) > this.toleranceSamples) {
      this.found.push({ atSample: this.delivered, samples: diff });
      this.skew += diff;
    }
    this.delivered += length;
  }

  discontinuities(): Discontinuity[] {
    return this.found.map((d) => ({ ...d }));
  }
}

/** The subset of a WebCodecs `AudioData` this module reads. */
export interface AudioDataLike {
  format: string | null;
  numberOfFrames: number;
  numberOfChannels: number;
  sampleRate: number;
  /** Microseconds. */
  timestamp: number;
  copyTo(
    destination: Float32Array | Int16Array,
    options: { planeIndex: number; format?: string },
  ): void;
}

/**
 * Channel 0 of an `AudioData` as float32. Handles `f32-planar`, `f32` and `s16` (plus
 * `s16-planar`); any other format is converted by the browser to `f32-planar`.
 */
export function audioDataToFloat32(data: AudioDataLike): Float32Array {
  const frames = data.numberOfFrames;
  const channels = Math.max(1, data.numberOfChannels);
  switch (data.format) {
    case "f32-planar": {
      const out = new Float32Array(frames);
      data.copyTo(out, { planeIndex: 0 });
      return out;
    }
    case "f32": {
      const all = new Float32Array(frames * channels);
      data.copyTo(all, { planeIndex: 0 });
      if (channels === 1) return all;
      const out = new Float32Array(frames);
      for (let i = 0; i < frames; i++) out[i] = all[i * channels] as number;
      return out;
    }
    case "s16":
    case "s16-planar": {
      const interleaved = data.format === "s16";
      const stride = interleaved ? channels : 1;
      const all = new Int16Array(interleaved ? frames * channels : frames);
      data.copyTo(all, { planeIndex: 0 });
      const out = new Float32Array(frames);
      for (let i = 0; i < frames; i++) out[i] = (all[i * stride] as number) / 32768;
      return out;
    }
    default: {
      const out = new Float32Array(frames);
      data.copyTo(out, { planeIndex: 0, format: "f32-planar" });
      return out;
    }
  }
}
