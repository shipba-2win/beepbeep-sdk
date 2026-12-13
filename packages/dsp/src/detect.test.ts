import { describe, expect, test } from "bun:test";
import {
  type ChirpSpec,
  DEFAULT_CHIRP_SPEC,
  NEAR_ULTRASONIC_CHIRP_SPEC,
} from "@beep-beep/protocol";
import { chirpLength, generateChirp } from "./chirp";
import { detectChirps } from "./detect";
import { synthesizeRoomRecording } from "./room";
import { synthesizeRecording } from "./synth";

const SPECS: [string, ChirpSpec][] = [
  ["2-6 kHz / 50 ms", DEFAULT_CHIRP_SPEC],
  ["17.5-20.5 kHz / 100 ms", NEAR_ULTRASONIC_CHIRP_SPEC],
];
const RATES = [44_100, 48_000];

function zeroCrossingHz(x: Float32Array, from: number, to: number, sampleRate: number): number {
  let crossings = 0;
  for (let i = from + 1; i < to; i++) {
    if ((x[i - 1] as number) < 0 !== (x[i] as number) < 0) crossings++;
  }
  return (crossings / 2 / (to - from)) * sampleRate;
}

describe("generateChirp", () => {
  for (const [label, spec] of SPECS) {
    for (const rate of RATES) {
      test(`${label} at ${rate} Hz`, () => {
        const chirp = generateChirp(spec, rate);
        expect(chirp.length).toBe(Math.round((spec.durationMs / 1000) * rate));
        expect(chirp.length).toBe(chirpLength(spec, rate));
        expect(chirp.every(Number.isFinite)).toBe(true);
        expect(Math.max(...chirp.map(Math.abs))).toBeGreaterThan(0.95);
        expect(Math.max(...chirp.map(Math.abs))).toBeLessThanOrEqual(1);

        // Fades: starts and ends near silence.
        expect(Math.abs(chirp[0] as number)).toBeLessThan(0.01);
        expect(Math.abs(chirp[chirp.length - 1] as number)).toBeLessThan(0.05);

        // Linear sweep from f0 to f1: early frequency is near f0, late near f1.
        const n = chirp.length;
        const early = zeroCrossingHz(chirp, Math.round(n * 0.1), Math.round(n * 0.2), rate);
        const late = zeroCrossingHz(chirp, Math.round(n * 0.8), Math.round(n * 0.9), rate);
        const expectedEarly = spec.f0Hz + (spec.f1Hz - spec.f0Hz) * 0.15;
        const expectedLate = spec.f0Hz + (spec.f1Hz - spec.f0Hz) * 0.85;
        expect(Math.abs(early - expectedEarly)).toBeLessThan(0.1 * (spec.f1Hz - spec.f0Hz));
        expect(Math.abs(late - expectedLate)).toBeLessThan(0.1 * (spec.f1Hz - spec.f0Hz));
      });
    }
  }

  test("supports a down-sweep and no fade", () => {
    const chirp = generateChirp({ f0Hz: 6000, f1Hz: 2000, durationMs: 50, fadeMs: 0 }, 48_000);
    const n = chirp.length;
    expect(zeroCrossingHz(chirp, 0, Math.round(n * 0.1), 48_000)).toBeGreaterThan(
      zeroCrossingHz(chirp, Math.round(n * 0.9), n, 48_000),
    );
  });
});

describe("detectChirps", () => {
  const TRUE_DELAYS = [4_321.37, 31_000.82, 70_555.5];

  for (const [label, spec] of SPECS) {
    for (const rate of RATES) {
      test(`finds 3 Chirps within 0.1 samples: ${label} at ${rate} Hz`, () => {
        const template = generateChirp(spec, rate);
        for (const seed of [1, 2, 3, 4, 5]) {
          const recording = synthesizeRecording({
            spec,
            sampleRate: rate,
            length: 3 * rate,
            chirps: [
              { delaySamples: TRUE_DELAYS[0] as number, gain: 0.6 },
              { delaySamples: TRUE_DELAYS[1] as number, gain: 0.4 },
              { delaySamples: TRUE_DELAYS[2] as number, gain: 0.3 },
            ],
            noiseStd: 0.05, // weakest Chirp is ~12 dB over the noise per sample
            seed,
          });
          const hits = detectChirps(recording, template, 3);
          expect(hits).toHaveLength(3);
          hits.forEach((hit, i) => {
            expect(Math.abs(hit.sampleIndex - (TRUE_DELAYS[i] as number))).toBeLessThan(0.1);
            expect(hit.confidence).toBeGreaterThan(0.4);
          });
        }
      });
    }
  }

  test("accurate over many fractional offsets without noise", () => {
    const rate = 44_100;
    const template = generateChirp(NEAR_ULTRASONIC_CHIRP_SPEC, rate);
    for (let i = 0; i < 20; i++) {
      const delay = 5_000 + i * 0.05 + i * 977;
      const recording = synthesizeRecording({
        spec: NEAR_ULTRASONIC_CHIRP_SPEC,
        sampleRate: rate,
        length: 40_000,
        chirps: [{ delaySamples: delay }],
      });
      const [hit] = detectChirps(recording, template, 1);
      expect(Math.abs((hit?.sampleIndex ?? Number.NaN) - delay)).toBeLessThan(0.05);
    }
  });

  test("Confidence is high for clean Chirps and low for noise-only windows", () => {
    const spec = DEFAULT_CHIRP_SPEC;
    const rate = 48_000;
    const template = generateChirp(spec, rate);

    const clean = synthesizeRecording({
      spec,
      sampleRate: rate,
      length: rate,
      chirps: [{ delaySamples: 10_000.3 }, { delaySamples: 30_000.6, gain: 0.5 }],
    });
    for (const hit of detectChirps(clean, template, 2)) {
      expect(hit.confidence).toBeGreaterThan(0.9);
    }

    for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
      const noise = synthesizeRecording({
        spec,
        sampleRate: rate,
        length: 3 * rate,
        chirps: [],
        noiseStd: 0.1,
        seed,
      });
      for (const hit of detectChirps(noise, template, 2)) {
        expect(hit.confidence).toBeLessThan(0.3);
      }
    }
  });

  test("a Chirp buried below the noise scores below a clean one", () => {
    const spec = DEFAULT_CHIRP_SPEC;
    const rate = 48_000;
    const template = generateChirp(spec, rate);
    const mk = (noiseStd: number) =>
      synthesizeRecording({
        spec,
        sampleRate: rate,
        length: rate,
        chirps: [{ delaySamples: 20_000 }],
        noiseStd,
      });
    const quiet = detectChirps(mk(0.01), template, 1)[0]?.confidence ?? 0;
    const loud = detectChirps(mk(1), template, 1)[0]?.confidence ?? 0;
    expect(quiet).toBeGreaterThan(loud);
  });

  test("returns hits sorted by position, and fewer when the recording is too short", () => {
    const spec = DEFAULT_CHIRP_SPEC;
    const rate = 48_000;
    const template = generateChirp(spec, rate);
    const recording = synthesizeRecording({
      spec,
      sampleRate: rate,
      length: rate,
      chirps: [
        { delaySamples: 30_000, gain: 1 },
        { delaySamples: 5_000, gain: 0.5 },
      ],
    });
    const hits = detectChirps(recording, template, 2);
    expect(hits.map((h) => Math.round(h.sampleIndex))).toEqual([5_000, 30_000]);
    expect(detectChirps(new Float32Array(10), template, 1)).toEqual([]);
    expect(detectChirps(recording, template, 0)).toEqual([]);
    expect(
      detectChirps(new Float32Array(rate), template, 2).every((h) => h.confidence < 0.01),
    ).toBe(true);
  });

  test("detects a ~3 s recording at 48 kHz in well under 100 ms", () => {
    const spec = DEFAULT_CHIRP_SPEC;
    const rate = 48_000;
    const template = generateChirp(spec, rate);
    const recording = synthesizeRecording({
      spec,
      sampleRate: rate,
      length: 3 * rate,
      chirps: [{ delaySamples: 10_000.5 }, { delaySamples: 60_000.25 }, { delaySamples: 110_000 }],
      noiseStd: 0.02,
    });
    detectChirps(recording, template, 3); // warm up the JIT and the twiddle cache
    const runs: number[] = [];
    for (let i = 0; i < 5; i++) {
      const start = performance.now();
      const hits = detectChirps(recording, template, 3);
      runs.push(performance.now() - start);
      expect(hits).toHaveLength(3);
    }
    expect(Math.min(...runs)).toBeLessThan(100);
  });

  describe("in a reverberant room", () => {
    // A 2-Peer Round as one Peer hears it: its own Chirp loud, the other Peer's 30 dB quieter
    // one Slot later, both with echoes (as much echo energy as direct sound) and low-frequency
    // background noise like talking. The plain normalised correlation scored these ~0.2-0.4,
    // under the server's 0.5 threshold, so real Rounds aborted with low-confidence.
    const rate = 48_000;
    const slot = Math.floor(0.25 * rate);
    for (const [name, spec] of SPECS) {
      test(`finds both Chirps confidently at the direct sound: ${name}`, () => {
        const template = generateChirp(spec, rate);
        for (const seed of [1, 2, 3, 4, 5]) {
          const own = 4_800 + seed * 37.3;
          const far = own + 24_000 + 140 + seed * 11.7;
          const recording = synthesizeRoomRecording({
            spec,
            sampleRate: rate,
            length: Math.ceil(1.1 * rate),
            chirps: [
              { delaySamples: own, gain: 0.8 },
              { delaySamples: far, gain: 0.025 },
            ],
            drrDb: -3,
            noiseStd: 0.002,
            lowNoiseStd: 0.05,
            seed,
          });
          const hits = detectChirps(recording, template, 2, { minSeparation: slot });
          expect(hits).toHaveLength(2);
          expect(Math.abs((hits[0]?.sampleIndex ?? 0) - own)).toBeLessThan(3);
          expect(Math.abs((hits[1]?.sampleIndex ?? 0) - far)).toBeLessThan(3);
          for (const hit of hits) expect(hit.confidence).toBeGreaterThan(0.9);
        }
      });

      test(`a missing Chirp scores low even next to a loud one: ${name}`, () => {
        const template = generateChirp(spec, rate);
        for (const seed of [1, 2, 3, 4, 5, 6]) {
          const recording = synthesizeRoomRecording({
            spec,
            sampleRate: rate,
            length: Math.ceil(1.1 * rate),
            chirps: [{ delaySamples: 4_800, gain: 0.8 }],
            drrDb: 0,
            noiseStd: 0.005,
            lowNoiseStd: 0.1,
            seed,
          });
          const hits = detectChirps(recording, template, 2, { minSeparation: slot });
          expect(Math.min(...hits.map((h) => h.confidence))).toBeLessThan(0.3);
        }
      });
    }

    test("reports the direct sound when an echo is louder", () => {
      const spec = DEFAULT_CHIRP_SPEC;
      const template = generateChirp(spec, rate);
      const recording = synthesizeRecording({
        spec,
        sampleRate: rate,
        length: rate,
        chirps: [
          { delaySamples: 10_000.4, gain: 0.6 },
          { delaySamples: 10_000.4 + 150, gain: 1 },
        ],
        noiseStd: 0.002,
      });
      const [hit] = detectChirps(recording, template, 1);
      expect(Math.abs((hit?.sampleIndex ?? 0) - 10_000.4)).toBeLessThan(0.5);
    });
  });
});
