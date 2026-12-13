/**
 * Proves a fresh project can consume the published packages. Packs the three
 * packages, installs the tarballs into temp projects (nothing comes from this
 * workspace or from the registry), then:
 *   A. type-checks and runs an import of createBeepBeepClient and createMockClient
 *      from @beep-beep/sdk (bun install, tsc, bun run);
 *   B. runs protocol and dsp alone in plain Node and in Bun, with every browser
 *      global removed and without @beep-beep/sdk installed (npm install).
 * Run after `bun run build`.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { packAll, root, run } from "./pack";

const packed = await packAll();
const tarball = (name: string) => {
  const found = packed.find((p) => p.name === name);
  if (!found) throw new Error(`no tarball for ${name}`);
  return found.tarball;
};
const tsc = join(root, "node_modules", ".bin", "tsc");

function project(label: string): string {
  return mkdtempSync(join(tmpdir(), `beepbeep-${label}-`));
}
function write(dir: string, file: string, text: string) {
  mkdirSync(join(dir, file, ".."), { recursive: true });
  writeFileSync(join(dir, file), text);
}
function manifest(dir: string, names: string[]) {
  const deps = Object.fromEntries(names.map((n) => [`@beep-beep/${n}`, `file:${tarball(n)}`]));
  // The tarballs depend on each other by real version; point those at the local tarballs too.
  const overrides = Object.fromEntries(
    ["protocol", "dsp"].map((n) => [`@beep-beep/${n}`, `file:${tarball(n)}`]),
  );
  write(
    dir,
    "package.json",
    JSON.stringify({
      name: "consumer",
      private: true,
      type: "module",
      dependencies: deps,
      overrides,
      resolutions: overrides,
    }),
  );
}

const dirs: string[] = [];
try {
  // A: sdk with types, installed by bun.
  const a = project("sdk");
  dirs.push(a);
  manifest(a, ["sdk"]);
  write(
    a,
    "index.ts",
    `import { createBeepBeepClient, createMockClient, type BeepBeepClient, DEFAULT_CHIRP_SPEC, PROTOCOL_VERSION } from "@beep-beep/sdk";
import { generateChirp } from "@beep-beep/dsp";

const mock: BeepBeepClient = createMockClient({ otherPeers: 1, latencyMs: 0, slotMs: 20, seed: 1 });
const real: BeepBeepClient = createBeepBeepClient({ serverUrl: "ws://localhost:0/ws" });
const chirp: Float32Array = generateChirp(DEFAULT_CHIRP_SPEC, 48000);

await mock.unlockAudio();
const session = await mock.create({ name: "consumer" });
const result = await session.measure();
console.log("mock round ok:", result.distances.length, "pair(s); protocol v" + PROTOCOL_VERSION);
console.log("real client:", typeof real.create, "; chirp samples:", chirp.length);
session.leave();
`,
  );
  write(
    a,
    "tsconfig.json",
    JSON.stringify({
      compilerOptions: {
        target: "ES2022",
        module: "ESNext",
        moduleResolution: "Bundler",
        lib: ["ES2022", "DOM", "DOM.Iterable"],
        types: [],
        strict: true,
        noEmit: true,
        skipLibCheck: false,
      },
      include: ["index.ts"],
    }),
  );
  console.log("A: bun install (sdk tarball)");
  await run(["bun", "install"], a);
  console.log("A: tsc --noEmit (strict, skipLibCheck off)");
  await run([tsc, "-p", "."], a);
  console.log("A: bun run index.ts");
  console.log((await run(["bun", "run", "index.ts"], a)).trim());

  // B: protocol and dsp alone, installed by npm, run by node and bun with browser globals absent.
  const b = project("server");
  dirs.push(b);
  manifest(b, ["protocol", "dsp"]);
  write(
    b,
    "main.mjs",
    `for (const g of ["window", "document", "AudioContext", "AudioWorkletNode", "MediaStream", "OfflineAudioContext"]) {
  if (g in globalThis) throw new Error("browser global present: " + g);
}
const protocol = await import("@beep-beep/protocol");
const dsp = await import("@beep-beep/dsp");
const msg = protocol.ClientMessage.parse(protocol.fixtures.clientMessages.create);
const chirp = dsp.generateChirp(protocol.DEFAULT_CHIRP_SPEC, 48000);
console.log(typeof process !== "undefined" && process.versions.bun ? "bun" : "node", "ok:", msg.type, "v" + protocol.PROTOCOL_VERSION, "chirp", chirp.length, "samples");
`,
  );
  console.log("B: npm install (protocol + dsp tarballs)");
  await run(["npm", "install", "--no-audit", "--no-fund", "--loglevel=error"], b);
  const installed = (await run(["ls", join(b, "node_modules", "@beep-beep")], b))
    .trim()
    .split("\n");
  if (installed.includes("sdk")) throw new Error("sdk must not be installed in project B");
  console.log("B: node main.mjs");
  console.log((await run(["node", "main.mjs"], b)).trim());
  console.log("B: bun main.mjs");
  console.log((await run(["bun", "main.mjs"], b)).trim());
  console.log("\nInstall check passed.");
} finally {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
}
