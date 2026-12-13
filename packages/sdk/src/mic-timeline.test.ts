import { describe, expect, test } from "bun:test";
import { type AudioDataLike, audioDataToFloat32, MicTimeline, WorkletClock } from "./mic-timeline";

const RATE = 48_000;
const BLOCK = 480;
const blockUs = (BLOCK / RATE) * 1e6;

/** A frame whose samples count up from `start`, so positions can be checked. */
function frame(index: number, start: number, timestampUs = index * blockUs + 1_000_000) {
  return {
    timestampUs,
    sampleRate: RATE,
    samples: Float32Array.from({ length: BLOCK }, (_, i) => start + i),
  };
}

describe("MicTimeline", () => {
  test("contiguous frames make a gap-free recording", () => {
    const t = new MicTimeline();
    for (let i = 0; i < 5; i++) t.push(frame(i, i * BLOCK));

    const r = t.finish();

    expect(r.sampleRate).toBe(RATE);
    expect(r.discontinuities).toEqual([]);
    expect(r.samples).toHaveLength(5 * BLOCK);
    expect(Array.from(r.samples.subarray(BLOCK - 1, BLOCK + 1))).toEqual([BLOCK - 1, BLOCK]);
  });

  test("+-4 sample jitter is not a discontinuity and shows up as the largest deviation", () => {
    const t = new MicTimeline();
    const us = (samples: number) => (samples / RATE) * 1e6;
    const jitter = [0, 4, -4, 3, -2, 4, -3];
    for (const [i, j] of jitter.entries()) {
      t.push(frame(i, i * BLOCK, 1_000_000 + i * blockUs + us(j)));
    }

    const r = t.finish();

    expect(r.discontinuities).toEqual([]);
    expect(Math.abs(r.maxDeviation)).toBeCloseTo(4, 1);
    expect(r.samples).toHaveLength(7 * BLOCK);
  });

  test("3 jumps of 12 samples in the same direction add up and are flagged", () => {
    const t = new MicTimeline();
    const us = (samples: number) => (samples / RATE) * 1e6;
    for (let i = 0; i < 8; i++) {
      const lost = Math.min(36, 12 * Math.max(0, i - 1)); // 12, 24, 36 from frame 2 on
      t.push(frame(i, i * BLOCK, 1_000_000 + i * blockUs + us(lost)));
    }

    const r = t.finish();

    expect(r.discontinuities).toEqual([{ atSample: 4 * BLOCK, samples: 36 }]);
  });

  test("a 64-sample loss inside a run of 10 ms frames is flagged and sized", () => {
    const t = new MicTimeline();
    for (let i = 0; i < 6; i++) {
      const lost = i >= 3 ? 64 : 0;
      t.push(frame(i, i * BLOCK, 1_000_000 + i * blockUs + (lost / RATE) * 1e6));
    }

    const r = t.finish();

    expect(r.discontinuities).toEqual([{ atSample: 3 * BLOCK, samples: 64 }]);
    expect(r.maxDeviation).toBe(64);
    expect(r.samples).toHaveLength(6 * BLOCK + 64);
    expect(r.samples[3 * BLOCK + 64]).toBe(3 * BLOCK); // later audio sits at its true position
  });

  test("the tolerance is an option", () => {
    const us = (samples: number) => (samples / RATE) * 1e6;
    const run = (toleranceSamples: number) => {
      const t = new MicTimeline({ toleranceSamples });
      t.push(frame(0, 0));
      t.push(frame(1, BLOCK, 1_000_000 + blockUs + us(40)));
      return t.finish().discontinuities.length;
    };

    expect(run(32)).toBe(1);
    expect(run(48)).toBe(0);
  });

  test("a dropped frame leaves a zero-filled gap and reports it", () => {
    const t = new MicTimeline();
    t.push(frame(0, 0));
    t.push(frame(1, BLOCK));
    t.push(frame(3, 3 * BLOCK)); // frame 2 never arrived
    t.push(frame(4, 4 * BLOCK));

    const r = t.finish();

    expect(r.discontinuities).toEqual([{ atSample: 2 * BLOCK, samples: BLOCK }]);
    expect(r.samples).toHaveLength(5 * BLOCK);
    expect(r.samples[2 * BLOCK + 5]).toBe(0);
    expect(r.samples[3 * BLOCK]).toBe(3 * BLOCK); // later samples keep their true position
  });

  test("a loss smaller than a frame is found and sized once it exceeds half a frame", () => {
    const small = (n: number) => ({
      timestampUs: (n * 128 * 1e6) / RATE,
      sampleRate: RATE,
      samples: new Float32Array(128),
    });
    const t = new MicTimeline();
    t.push(small(0));
    t.push({ ...small(1), timestampUs: small(1).timestampUs + (100 / RATE) * 1e6 }); // 100 lost
    t.push({ ...small(2), timestampUs: small(2).timestampUs + (100 / RATE) * 1e6 }); // none more
    t.push({ ...small(3), timestampUs: small(3).timestampUs + (130 / RATE) * 1e6 }); // 30: tolerated

    expect(t.finish().discontinuities).toEqual([{ atSample: 128, samples: 100 }]);
  });

  test("a repeated frame is reported as negative and overwrites the repeated span", () => {
    const t = new MicTimeline();
    t.push(frame(0, 0));
    t.push(frame(1, BLOCK));
    t.push(frame(1, BLOCK)); // the same block again, with its original timestamp
    t.push(frame(2, 2 * BLOCK));

    const r = t.finish();

    expect(r.discontinuities).toEqual([{ atSample: 2 * BLOCK, samples: -BLOCK }]);
    expect(r.samples).toHaveLength(3 * BLOCK);
    expect(r.samples[2 * BLOCK]).toBe(2 * BLOCK);
  });

  test("uses the first frame's timestamp as origin, whatever its value", () => {
    const t = new MicTimeline();
    t.push(frame(0, 0, 9_000_000_000));
    t.push(frame(1, BLOCK, 9_000_000_000 + blockUs));

    expect(t.finish().discontinuities).toEqual([]);
  });

  test("keeps the frames' own sample rate", () => {
    const t = new MicTimeline();
    t.push({ timestampUs: 0, sampleRate: 44_100, samples: new Float32Array(441) });

    expect(t.finish().sampleRate).toBe(44_100);
  });

  test("ignores frames past maxSamples", () => {
    const t = new MicTimeline({ maxSamples: BLOCK + 10 });
    for (let i = 0; i < 4; i++) t.push(frame(i, i * BLOCK));

    expect(t.finish().samples).toHaveLength(BLOCK + 10);
  });
});

describe("WorkletClock", () => {
  test("blocks delivered as fast as the context renders are clean", () => {
    const c = new WorkletClock();
    for (let i = 0; i < 100; i++) c.push(5000 + i * 128, 128);

    expect(c.discontinuities()).toEqual([]);
    expect(c.length).toBe(12_800);
  });

  test("a skipped render quantum is reported once, where it happened", () => {
    const c = new WorkletClock();
    for (let i = 0; i < 10; i++) c.push(i * 128, 128);
    for (let i = 11; i < 20; i++) c.push(i * 128, 128); // quantum 10 missing

    expect(c.discontinuities()).toEqual([{ atSample: 1280, samples: 128 }]);
  });

  test("small drifts that add up past the tolerance are reported", () => {
    const c = new WorkletClock();
    for (let i = 0; i < 8; i++) c.push(i * 128 + Math.min(i, 3) * 12, 128);

    expect(c.discontinuities()).toEqual([{ atSample: 3 * 128, samples: 36 }]);
    expect(c.maxDeviation).toBe(36);
  });

  test("the tolerance is an option", () => {
    const c = new WorkletClock(8);
    c.push(0, 128);
    c.push(128 + 9, 128);

    expect(c.discontinuities()).toEqual([{ atSample: 128, samples: 9 }]);
  });

  test("a difference within 32 frames is tolerated, 33 is not", () => {
    const small = new WorkletClock();
    small.push(0, 128);
    small.push(128 + 32, 128);
    const big = new WorkletClock();
    big.push(0, 128);
    big.push(128 + 33, 128);

    expect(small.discontinuities()).toEqual([]);
    expect(big.discontinuities()).toEqual([{ atSample: 128, samples: 33 }]);
  });
});

/** Fake AudioData backed by per-channel float values. */
function fakeAudioData(format: string, channels: number[][], planar: boolean): AudioDataLike {
  const frames = channels[0]?.length ?? 0;
  return {
    format,
    numberOfFrames: frames,
    numberOfChannels: channels.length,
    sampleRate: RATE,
    timestamp: 0,
    copyTo(dest, options) {
      if (options.format && options.format !== "f32-planar") throw new Error("unsupported");
      const toS16 = format.startsWith("s16");
      const value = (c: number, i: number) =>
        toS16 && !options.format
          ? Math.round((channels[c]?.[i] ?? 0) * 32768)
          : (channels[c]?.[i] ?? 0);
      if (planar || options.format) {
        for (let i = 0; i < frames; i++) dest[i] = value(options.planeIndex, i);
      } else {
        for (let i = 0; i < frames; i++)
          for (let c = 0; c < channels.length; c++) dest[i * channels.length + c] = value(c, i);
      }
    },
  };
}

describe("audioDataToFloat32", () => {
  const left = [0, 0.25, -0.5, 0.75];
  const right = [1, 1, 1, 1];

  test("f32-planar mono", () => {
    expect(Array.from(audioDataToFloat32(fakeAudioData("f32-planar", [left], true)))).toEqual(left);
  });

  test("f32-planar stereo takes channel 0", () => {
    const out = audioDataToFloat32(fakeAudioData("f32-planar", [left, right], true));
    expect(Array.from(out)).toEqual(left);
  });

  test("f32 interleaved stereo takes channel 0", () => {
    const out = audioDataToFloat32(fakeAudioData("f32", [left, right], false));
    expect(Array.from(out)).toEqual(left);
  });

  test("s16 interleaved stereo is scaled to [-1, 1) and takes channel 0", () => {
    const out = audioDataToFloat32(fakeAudioData("s16", [left, right], false));
    expect(Array.from(out)).toEqual(left);
  });

  test("s16 mono", () => {
    const out = audioDataToFloat32(fakeAudioData("s16", [[-1, 0.5]], false));
    expect(Array.from(out)).toEqual([-1, 0.5]);
  });

  test("other formats are converted by the browser to f32-planar", () => {
    const out = audioDataToFloat32(fakeAudioData("s32", [left], true));
    expect(Array.from(out)).toEqual(left);
  });
});
