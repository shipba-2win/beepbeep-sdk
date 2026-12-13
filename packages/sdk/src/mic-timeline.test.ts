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

  test("timestamp jitter under half a frame is not a discontinuity", () => {
    const t = new MicTimeline();
    t.push(frame(0, 0));
    t.push(frame(1, BLOCK, blockUs + 1_000_000 + blockUs * 0.4));
    t.push(frame(2, 2 * BLOCK, 2 * blockUs + 1_000_000 + blockUs * 0.1));

    expect(t.finish().discontinuities).toEqual([]);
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
    const t = new MicTimeline(BLOCK + 10);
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
