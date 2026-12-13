/**
 * Distance sweep for first-arrival selection. A Chirp is heard at 0.5-4 m: the direct sound
 * weakens as 1/distance while a strong early reflection (0.3-5 ms later) keeps its level, so
 * past ~2 m the reflection is the louder one. Prints the median and worst error of the hit's
 * position (in cm of sound travel) for the earlier amplitude rule and the sharpness rule.
 *
 *   bun --conditions=beepbeep-source packages/dsp/bench/first-arrival-bench.ts
 *   RATIOS=0.3,0.4,0.5,0.85 TRIALS=40 bun --conditions=beepbeep-source packages/dsp/bench/first-arrival-bench.ts
 */
import type { ChirpSpec } from "@beep-beep/protocol";
import { detectChirps, generateChirp } from "../src/index";
import { synthesizeRoomRecording } from "../src/room";

const SPEED_OF_SOUND = 343;
const trials = Number(process.env.TRIALS ?? 30);
const distances = [0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4];
const ratios = (process.env.RATIOS ?? "0.4").split(",").map(Number);
const specs: Record<string, ChirpSpec> = {
  "2-6 kHz / 50 ms": { f0Hz: 2000, f1Hz: 6000, durationMs: 50, fadeMs: 5 },
  "17.5-20.5 kHz / 100 ms": { f0Hz: 17_500, f1Hz: 20_500, durationMs: 100, fadeMs: 10 },
};

interface Method {
  name: string;
  options: Parameters<typeof detectChirps>[3];
}
const methods: Method[] = [
  { name: "old (amplitude 50%)", options: { firstArrivalMethod: "amplitude" } },
  ...ratios.map((r) => ({
    name: `new (sharpness ${Math.round(r * 100)}%)`,
    options: { firstArrivalMethod: "sharpness" as const, firstArrivalRatio: r },
  })),
];

const median = (v: number[]) => [...v].sort((a, b) => a - b)[Math.floor(v.length / 2)] as number;

for (const [specName, spec] of Object.entries(specs)) {
  for (const sampleRate of [44_100, 48_000]) {
    const template = generateChirp(spec, sampleRate);
    const cmPerSample = (SPEED_OF_SOUND / sampleRate) * 100;
    console.log(`\n${specName} at ${sampleRate} Hz (errors in cm, median / worst)`);
    console.log(
      `${"distance".padEnd(9)}${"reflection".padEnd(12)}${methods.map((m) => m.name.padEnd(26)).join("")}`,
    );
    for (const d of distances) {
      const direct = 0.4 / d; // amplitude falls with distance
      const rel = d / 2; // the reflection keeps its level: 0.25x the direct sound at 0.5 m, 2x at 4 m
      const errs = methods.map(() => [] as number[]);
      for (let t = 0; t < trials; t++) {
        const delay = 0.1 * sampleRate + t * 37.3;
        const delayMs = 0.3 + (4.7 * t) / Math.max(1, trials - 1);
        const rec = synthesizeRoomRecording({
          spec,
          sampleRate,
          length: Math.ceil(0.6 * sampleRate),
          chirps: [{ delaySamples: delay, gain: direct }],
          strongReflection: { gain: rel, delayMs },
          drrDb: 3,
          noiseStd: 0.002,
          lowNoiseStd: 0.03,
          seed: t + 1,
        });
        methods.forEach((method, i) => {
          const [hit] = detectChirps(rec, template, 1, method.options);
          errs[i]?.push(Math.abs((hit?.sampleIndex ?? Number.NaN) - delay) * cmPerSample);
        });
      }
      const cells = errs.map((e) =>
        `${median(e).toFixed(1)} / ${Math.max(...e).toFixed(1)}`.padEnd(26),
      );
      console.log(`${`${d} m`.padEnd(9)}${`${rel.toFixed(1)}x`.padEnd(12)}${cells.join("")}`);
    }
  }
}
