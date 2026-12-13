/**
 * Publishes the three packages to npm, dependencies first.
 *
 *   bun run scripts/release.ts <tag> [--dry-run]
 *
 * <tag> is the release tag (for example v0.2.0). Every package.json version must equal it
 * without the leading "v". Tarballs come from `bun pm pack`, which replaces workspace:* with
 * real versions. They are published with `npm publish --provenance` (needs the GitHub Actions
 * OIDC token; NODE_AUTH_TOKEN carries NPM_TOKEN). Versions already on npm are skipped, so a
 * failed run can be re-run.
 */
import { packAll, run } from "./pack";

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const tag = args.find((a) => !a.startsWith("--"));
if (!tag || !/^v\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(tag)) {
  console.error("usage: bun run scripts/release.ts vX.Y.Z[-prerelease] [--dry-run]");
  process.exit(2);
}
const version = tag.slice(1);

const packed = await packAll();
const manifests = await Promise.all(
  packed.map(async (p) => ({
    pkg: p,
    json: JSON.parse(await run(["tar", "-xzOf", p.tarball, "package/package.json"], p.dir)) as {
      name: string;
      version: string;
    },
  })),
);
const mismatched = manifests.filter((m) => m.json.version !== version);
if (mismatched.length > 0) {
  console.error(
    `Tag ${tag} does not match package versions: ${mismatched.map((m) => `${m.json.name}@${m.json.version}`).join(", ")}`,
  );
  process.exit(1);
}
const prerelease = version.includes("-");

for (const { pkg, json } of manifests) {
  const spec = `${json.name}@${json.version}`;
  let published = false;
  try {
    await run(["npm", "view", spec, "version"], pkg.dir);
    published = true;
  } catch {
    // 404: not published yet
  }
  if (published) {
    console.log(`${spec} is already on npm, skipping`);
    continue;
  }
  const cmd = [
    "npm",
    "publish",
    pkg.tarball,
    "--access",
    "public",
    "--tag",
    prerelease ? "next" : "latest",
  ];
  // Provenance needs the Actions OIDC token, which a dry run in a pull request job doesn't have.
  if (dryRun) cmd.push("--dry-run");
  else cmd.push("--provenance");
  console.log(`${dryRun ? "[dry run] " : ""}publishing ${spec}`);
  console.log((await run(cmd, pkg.dir)).trim());
}
