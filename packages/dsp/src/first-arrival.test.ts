import { describe, expect, test } from "bun:test";
import {
  type ChirpSpec,
  DEFAULT_CHIRP_SPEC,
  NEAR_ULTRASONIC_CHIRP_SPEC,
} from "@beep-beep/protocol";
import { generateChirp } from "./chirp";
import { detectChirps } from "./detect";
import { roomEchoes, synthesizeRoomRecording } from "./room";

const SPECS: [string, ChirpSpec][] = [
  ["2-6 kHz / 50 ms", DEFAULT_CHIRP_SPEC],
  ["17.5-20.5 kHz / 100 ms", NEAR_ULTRASONIC_CHIRP_SPEC],
];
const RATES = [44_100, 48_000];
// Spread over the 0.3-5 ms a reflection off a nearby wall, table or the body takes.
const DELAYS_MS = [0.3, 0.45, 0.7, 1, 1.4, 2, 2.9, 3.7, 5];

describe("roomEchoes with a strong reflection", () => {
  test("places it at its delay with its gain relative to the direct sound", () => {
    const rate = 48_000;
    for (const drrDb of [-6, 0, 6]) {
      const plain = roomEchoes(rate, { drrDb, seed: 3 });
      const h = roomEchoes(rate, { drrDb, seed: 3, strongReflection: { gain: 2, delayMs: 0.5 } });
      expect((h[24] as number) - (plain[24] as number)).toBeCloseTo(2, 9);
      expect(h.filter((v, i) => i !== 24 && v !== plain[i])).toHaveLength(0);
    }
  });
});

describe("detectChirps picks the direct sound when a reflection is stronger", () => {
  for (const [label, spec] of SPECS) {
    for (const rate of RATES) {
      test(`within 2 samples, reflections up to +6 dB: ${label} at ${rate} Hz`, () => {
        const template = generateChirp(spec, rate);
        let trial = 0;
        for (const gain of [1, 1.5, 2]) {
          for (const delayMs of DELAYS_MS) {
            trial++;
            const delay = 2_000 + trial * 7.37;
            const recording = synthesizeRoomRecording({
              spec,
              sampleRate: rate,
              length: Math.ceil(0.25 * rate),
              chirps: [{ delaySamples: delay, gain: 0.1 }],
              strongReflection: { gain: trial % 2 ? gain : -gain, delayMs },
              rt60Ms: 150,
              drrDb: 3,
              noiseStd: 0.002,
              lowNoiseStd: 0.03,
              seed: trial,
            });
            const [hit] = detectChirps(recording, template, 1);
            const error = (hit?.sampleIndex ?? Number.NaN) - delay;
            expect({ gain, delayMs, error: Math.abs(error) < 2 }).toEqual({
              gain,
              delayMs,
              error: true,
            });
            expect(hit?.confidence).toBeGreaterThan(0.9);
          }
        }
      });
    }
  }

  test("the old amplitude rule takes the reflection, the default doesn't", () => {
    const spec = DEFAULT_CHIRP_SPEC;
    const rate = 48_000;
    const template = generateChirp(spec, rate);
    const delay = 3_000.4;
    const recording = synthesizeRoomRecording({
      spec,
      sampleRate: rate,
      length: Math.ceil(0.25 * rate),
      chirps: [{ delaySamples: delay, gain: 0.1 }],
      strongReflection: { gain: 2.2, delayMs: 3 },
      rt60Ms: 150,
      drrDb: 3,
      noiseStd: 0.002,
    });
    const [amplitude] = detectChirps(recording, template, 1, { firstArrivalMethod: "amplitude" });
    const [sharpness] = detectChirps(recording, template, 1);
    expect(Math.abs((amplitude?.sampleIndex ?? 0) - delay - 144)).toBeLessThan(2);
    expect(Math.abs((sharpness?.sampleIndex ?? 0) - delay)).toBeLessThan(2);
  });

  test("a missing Chirp still scores low next to one with a strong reflection", () => {
    const rate = 48_000;
    const slot = Math.floor(0.25 * rate);
    for (const [, spec] of SPECS) {
      const template = generateChirp(spec, rate);
      for (const seed of [1, 2, 3, 4]) {
        const recording = synthesizeRoomRecording({
          spec,
          sampleRate: rate,
          length: Math.ceil(1.1 * rate),
          chirps: [{ delaySamples: 4_800, gain: 0.4 }],
          strongReflection: { gain: 2, delayMs: 1 + seed },
          noiseStd: 0.005,
          lowNoiseStd: 0.1,
          seed,
        });
        const hits = detectChirps(recording, template, 2, { minSeparation: slot });
        expect(Math.abs((hits[0]?.sampleIndex ?? 0) - 4_800)).toBeLessThan(2);
        expect(Math.min(...hits.map((h) => h.confidence))).toBeLessThan(0.3);
      }
    }
  });

  test("noise before the Chirp can't pass for the direct sound", () => {
    const spec = NEAR_ULTRASONIC_CHIRP_SPEC;
    const rate = 48_000;
    const template = generateChirp(spec, rate);
    for (const seed of [1, 2, 3, 4, 5, 6]) {
      const delay = 3_000 + seed * 13.1;
      const recording = synthesizeRoomRecording({
        spec,
        sampleRate: rate,
        length: Math.ceil(0.25 * rate),
        chirps: [{ delaySamples: delay, gain: 0.05 }],
        rt60Ms: 150,
        noiseStd: 0.01,
        lowNoiseStd: 0.1,
        seed,
      });
      const [hit] = detectChirps(recording, template, 1);
      expect(Math.abs((hit?.sampleIndex ?? 0) - delay)).toBeLessThan(2);
    }
  });
});
