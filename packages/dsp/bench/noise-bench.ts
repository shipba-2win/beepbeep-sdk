/**
 * Confidence of the strongest peaks when the other Peer's Chirp is missing (false positives),
 * and how weak a far Chirp can get before detection fails.
 *
 *   bun --conditions=beepbeep-source packages/dsp/bench/noise-bench.ts
 */
import { detectChirps, generateChirp } from "../src/index";
import { synthesizeRoomRecording } from "../src/room";

const sampleRate = 48_000;
const specs = {
  audible: { f0Hz: 2000, f1Hz: 6000, durationMs: 50, fadeMs: 5 },
  ultra: { f0Hz: 17_500, f1Hz: 20_500, durationMs: 50, fadeMs: 5 },
};
const sep = Math.floor(0.25 * sampleRate);

for (const [name, spec] of Object.entries(specs)) {
  const t = generateChirp(spec, sampleRate);
  // 1) Missing far Chirp: only noise where it should be. Second hit's Confidence must be low.
  const fp: number[] = [];
  for (let s = 1; s <= 30; s++) {
    for (const low of [0, 0.05, 0.1]) {
      const rec = synthesizeRoomRecording({
        spec,
        sampleRate,
        length: Math.ceil(1.1 * sampleRate),
        chirps: [{ delaySamples: 4800, gain: 0.8 }],
        noiseStd: 0.005,
        lowNoiseStd: low,
        drrDb: 0,
        seed: s,
      });
      const hits = detectChirps(rec, t, 2, { minSeparation: sep });
      fp.push(Math.min(...hits.map((h) => h.confidence)));
    }
  }
  console.log(`${name}: missing Chirp -> max false Confidence ${Math.max(...fp).toFixed(2)}`);
  // 2) Far Chirp gain sweep: success = second hit within 3 samples and Confidence >= 0.5.
  for (const gainDb of [-36, -42, -48, -54, -60]) {
    let ok = 0;
    const N = 15;
    for (let s = 1; s <= N; s++) {
      const far = 4800 + 24_000 + 140 + s * 13.3;
      const rec = synthesizeRoomRecording({
        spec,
        sampleRate,
        length: Math.ceil(1.1 * sampleRate),
        chirps: [
          { delaySamples: 4800, gain: 0.8 },
          { delaySamples: far, gain: 10 ** (gainDb / 20) },
        ],
        noiseStd: 0.002,
        lowNoiseStd: 0.05,
        drrDb: -3,
        seed: s,
      });
      const check = (hits: { sampleIndex: number; confidence: number }[]) =>
        hits.length === 2 &&
        Math.abs((hits[1]?.sampleIndex ?? 0) - far) <= 3 &&
        hits.every((h) => h.confidence >= 0.5);
      if (check(detectChirps(rec, t, 2, { minSeparation: sep }))) ok++;
    }
    console.log(`  far ${gainDb} dB: ${Math.round((ok / N) * 100)}% ok`);
  }
}
