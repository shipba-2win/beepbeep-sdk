import { join, resolve } from "node:path";
import type { BunPlugin } from "bun";

const packages = resolve(import.meta.dir, "..", "packages");

/**
 * Bundler plugin for dev-only bundles (the playground): resolves @beep-beep/* to package
 * source, the same thing the `beepbeep-source` export condition does for `bun test`.
 */
const plugin: BunPlugin = {
  name: "beepbeep-source",
  setup(build) {
    build.onResolve({ filter: /^@beep-beep\/(protocol|dsp|sdk)$/ }, (args) => ({
      path: join(packages, args.path.slice("@beep-beep/".length), "src", "index.ts"),
    }));
  },
};
export default plugin;
