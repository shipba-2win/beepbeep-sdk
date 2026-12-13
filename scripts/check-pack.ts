/**
 * Packs each package and fails when the tarball holds anything outside the
 * allowlist or any test-only path (fake server, simulated room, tests, playground).
 * Run after `bun run build`.
 */
import { packAll, run } from "./pack";

const allowed = [
  /^package\.json$/,
  /^README(\.md)?$/,
  /^LICENSE(\.md)?$/,
  /^dist\/.+\.(js|d\.ts)$/,
];
const forbidden = [
  /(^|\/)test\//,
  /(^|\/)tests\//,
  /(^|\/)playground\//,
  /\.test\.[cm]?[jt]s$/,
  /\.test\.d\.ts$/,
  /fake-server/,
  /simulated-room/,
  /(^|\/)src\//,
  /dist-test/,
  /\.tsbuildinfo$/,
  /\.map$/,
  /tsconfig/,
];

const packed = await packAll();
const problems: string[] = [];
for (const pkg of packed) {
  console.log(`\n@beep-beep/${pkg.name}: ${pkg.files.length} files`);
  for (const f of pkg.files) console.log(`  ${f}`);
  for (const required of ["package.json", "README.md", "LICENSE"])
    if (!pkg.files.includes(required)) problems.push(`${pkg.name}: ${required} is missing`);
  if (!pkg.files.includes("dist/index.js")) problems.push(`${pkg.name}: dist/index.js is missing`);
  if (!pkg.files.includes("dist/index.d.ts"))
    problems.push(`${pkg.name}: dist/index.d.ts is missing`);
  const manifest = await run(["tar", "-xzOf", pkg.tarball, "package/package.json"], pkg.dir);
  if (manifest.includes("workspace:"))
    problems.push(`${pkg.name}: package.json still has workspace: ranges`);
  for (const f of pkg.files) {
    if (forbidden.some((re) => re.test(f))) problems.push(`${pkg.name}: forbidden path ${f}`);
    else if (!allowed.some((re) => re.test(f))) problems.push(`${pkg.name}: unexpected path ${f}`);
  }
}
if (problems.length > 0) {
  console.error(`\nPack check failed:\n${problems.map((p) => `- ${p}`).join("\n")}`);
  process.exit(1);
}
console.log("\nPack check passed.");
