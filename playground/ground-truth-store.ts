import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { type GroundTruthRecord, isGroundTruthRecord } from "./ground-truth-record";

const maxWavBytes = 32 * 1024 * 1024;
const safe = (s: string, max = 40) => s.replace(/[^\w-]/g, "_").slice(0, max) || "x";

/**
 * Store one ground-truth record: a multipart POST with a `meta` JSON field (a
 * {@link GroundTruthRecord} without `wav`) and an optional `wav` file. Writes
 * `<root>/runs/<session>/<roundId>-<name>.json` and `.wav`.
 */
export async function saveGroundTruth(req: Request, root: string): Promise<Response> {
  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return new Response("Expected multipart form data", { status: 400 });
  }
  let meta: unknown;
  try {
    meta = JSON.parse(String(form.get("meta") ?? ""));
  } catch {
    return new Response("meta is not JSON", { status: 400 });
  }
  if (!isGroundTruthRecord(meta))
    return new Response("meta is not a ground-truth record", { status: 400 });
  const wav = form.get("wav");
  if (wav instanceof File && wav.size > maxWavBytes) {
    return new Response("Recording too large", { status: 413 });
  }

  const dir = join(root, "runs", safe(meta.sessionCode));
  mkdirSync(dir, { recursive: true });
  const base = `${safe(meta.roundId)}-${safe(meta.device.name, 32)}`;
  const hasWav = wav instanceof File && wav.size > 0;
  const record: GroundTruthRecord = { ...meta, wav: hasWav ? `${base}.wav` : null };
  if (hasWav) await Bun.write(join(dir, `${base}.wav`), wav);
  await Bun.write(join(dir, `${base}.json`), JSON.stringify(record, null, 2));
  console.log(`Saved ground-truth record ${join(dir, base)}`);
  return new Response(null, { status: 204 });
}
