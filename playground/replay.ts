/**
 * Replay recordings saved by the playground (playground/recordings/*.wav + .json) through the
 * same detection the SDK runs, and print where each Chirp was found and with what Confidence.
 *
 *   bun --conditions=beepbeep-source playground/replay.ts [file.wav ...]
 *
 * With no arguments it replays the 10 newest recordings.
 */
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { detectChirps, generateChirp } from "@beep-beep/dsp";

const dir = join(import.meta.dir, "recordings");
const files = process.argv.slice(2).length
  ? process.argv.slice(2)
  : readdirSync(dir)
      .filter((f) => f.endsWith(".wav"))
      .sort()
      .slice(-10)
      .map((f) => join(dir, f));

function readWav(buf: ArrayBuffer): { samples: Float32Array; sampleRate: number } {
  const v = new DataView(buf);
  const sampleRate = v.getUint32(24, true);
  return { samples: new Float32Array(buf.slice(44)), sampleRate };
}

for (const file of files) {
  const meta = await Bun.file(file.replace(/\.wav$/, ".json")).json();
  const { samples, sampleRate } = readWav(await Bun.file(file).arrayBuffer());
  const chirp = JSON.parse(meta.chirp);
  const count = JSON.parse(meta.summary).hits.length || 2;
  const template = generateChirp(chirp, sampleRate);
  const hits = detectChirps(samples, template, count);
  let peak = 0;
  for (const s of samples) peak = Math.max(peak, Math.abs(s));
  const ms = (i: number) => ((i / sampleRate) * 1000).toFixed(1);
  console.log(
    `${file.split("/").pop()}  ${meta.name}  ${sampleRate} Hz  ${ms(samples.length)} ms  peak ${(20 * Math.log10(peak || 1e-9)).toFixed(1)} dBFS`,
  );
  for (const h of hits)
    console.log(`  chirp at ${ms(h.sampleIndex)} ms  confidence ${h.confidence.toFixed(3)}`);
}
