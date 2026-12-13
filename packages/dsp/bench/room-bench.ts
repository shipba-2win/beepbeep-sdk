/**
 * Detection benchmark in simulated rooms: how often a 2-Peer Round would pass the server's
 * Confidence threshold with both Chirps placed within a few samples of the direct sound.
 *
 *   bun --conditions=beepbeep-source packages/dsp/bench/room-bench.ts
 */
import type { ChirpSpec } from "@beep-beep/protocol";
import { type ChirpHit, detectChirps, generateChirp } from "../src/index";
import { synthesizeRoomRecording } from "../src/room";

const sampleRate = 48_000;
const threshold = 0.5;
const tolSamples = 3;
const trials = Number(process.env.TRIALS ?? 20);

type Detector = (rec: Float32Array, spec: ChirpSpec, count: number, slotMs: number) => ChirpHit[];
const detectors: Record<string, Detector> = {
  current: (rec, spec, count, slotMs) =>
    detectChirps(rec, generateChirp(spec, sampleRate), count, {
      minSeparation: Math.floor(((slotMs / 2) * sampleRate) / 1000),
    }),
};
const extra = process.env.DETECTOR;
if (extra) Object.assign(detectors, await import(extra));

const specs: Record<string, ChirpSpec> = {
  "audible 2-6k 50ms": { f0Hz: 2000, f1Hz: 6000, durationMs: 50, fadeMs: 5 },
  "ultra 17.5-20.5k 50ms": { f0Hz: 17_500, f1Hz: 20_500, durationMs: 50, fadeMs: 5 },
  "ultra 17.5-20.5k 100ms": { f0Hz: 17_500, f1Hz: 20_500, durationMs: 100, fadeMs: 10 },
};

// Own Chirp is loud (speaker next to mic); the other Peer's is far quieter.
const rooms = [
  { name: "drr +3, far -26 dB, quiet", drrDb: 3, farGain: 0.05, noise: 0.002, low: 0 },
  { name: "drr  0, far -26 dB, talk", drrDb: 0, farGain: 0.05, noise: 0.002, low: 0.05 },
  { name: "drr -3, far -32 dB, talk", drrDb: -3, farGain: 0.025, noise: 0.002, low: 0.05 },
  { name: "drr -6, far -32 dB, noisy", drrDb: -6, farGain: 0.025, noise: 0.005, low: 0.1 },
];

for (const [specName, spec] of Object.entries(specs)) {
  for (const room of rooms) {
    const tally: Record<string, { ok: number; conf: number[] }> = {};
    for (const name of Object.keys(detectors)) tally[name] = { ok: 0, conf: [] };
    for (let t = 0; t < trials; t++) {
      const own = 0.1 * sampleRate + t * 37.3;
      const far = own + 0.5 * sampleRate + 140 + t * 11.7;
      const truth = [own, far];
      const rec = synthesizeRoomRecording({
        spec,
        sampleRate,
        length: Math.ceil(1.1 * sampleRate),
        chirps: [
          { delaySamples: own, gain: 0.8 },
          { delaySamples: far, gain: room.farGain },
        ],
        noiseStd: room.noise,
        lowNoiseStd: room.low,
        drrDb: room.drrDb,
        seed: t + 1,
      });
      for (const [name, detect] of Object.entries(detectors)) {
        const hits = detect(rec, spec, 2, 500);
        const placed =
          hits.length === 2 &&
          hits.every((h, i) => Math.abs(h.sampleIndex - (truth[i] as number)) <= tolSamples);
        const confident = hits.every((h) => h.confidence >= threshold);
        if (placed && confident) (tally[name] as { ok: number }).ok++;
        tally[name]?.conf.push(...hits.map((h) => h.confidence));
      }
    }
    const cells = Object.entries(tally).map(([name, { ok, conf }]) => {
      const sorted = conf.sort((a, b) => a - b);
      return `${name}: ${String(Math.round((ok / trials) * 100)).padStart(3)}% ok, min conf ${sorted[0]?.toFixed(2)}`;
    });
    console.log(`${specName.padEnd(24)} ${room.name.padEnd(34)} ${cells.join(" | ")}`);
  }
}
