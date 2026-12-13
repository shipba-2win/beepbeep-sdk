import { copyFileSync, mkdirSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export const root = resolve(import.meta.dir, "..");
/** Publish order: dependencies first. */
export const packages = ["protocol", "dsp", "sdk"] as const;

/** Runs a command and returns stdout; throws with the output when it fails. */
export async function run(cmd: string[], cwd: string): Promise<string> {
  const proc = Bun.spawn(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) throw new Error(`${cmd.join(" ")} (in ${cwd}) exited ${code}\n${out}\n${err}`);
  return out;
}

export interface PackedPackage {
  name: string;
  dir: string;
  tarball: string;
  files: string[];
}

/**
 * Packs every package with `bun pm pack` (workspace:* is resolved to real versions), after
 * copying the root LICENSE into each package.
 */
export async function packAll(destination?: string): Promise<PackedPackage[]> {
  const dest = destination ?? mkdtempSync(join(tmpdir(), "beepbeep-pack-"));
  mkdirSync(dest, { recursive: true });
  const result: PackedPackage[] = [];
  for (const name of packages) {
    const dir = join(root, "packages", name);
    // The root LICENSE is the single source; each tarball gets a copy (git-ignored in packages/).
    copyFileSync(join(root, "LICENSE"), join(dir, "LICENSE"));
    const before = new Set(readdirSync(dest));
    await run(["bun", "pm", "pack", "--destination", dest], dir);
    const created = readdirSync(dest).filter((f) => f.endsWith(".tgz") && !before.has(f));
    if (created.length !== 1)
      throw new Error(`expected one new tarball for ${name}, got ${created}`);
    const tarball = join(dest, created[0] as string);
    const listing = await run(["tar", "-tzf", tarball], dir);
    const files = listing
      .split("\n")
      .filter((l) => l && !l.endsWith("/"))
      .map((l) => l.replace(/^package\//, ""))
      .sort();
    result.push({ name, dir, tarball, files });
  }
  return result;
}
