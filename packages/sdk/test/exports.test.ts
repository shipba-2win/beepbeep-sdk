import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import * as sdk from "../src/index";

const pkgDir = resolve(import.meta.dir, "..");
const pkg = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")) as {
  exports: Record<string, unknown>;
  files?: string[];
};

describe("the fake server is not reachable from the package", () => {
  test("package.json exposes only the built entry point (and package.json)", () => {
    expect(pkg.exports).toEqual({
      ".": {
        "beepbeep-source": "./src/index.ts",
        types: "./dist/index.d.ts",
        import: "./dist/index.js",
      },
      "./package.json": "./package.json",
    });
    expect(pkg.files).toEqual(["dist", "!dist/.tsbuildinfo", "README.md", "LICENSE"]);
  });

  test("the public exports contain no fake server", () => {
    const names = Object.keys(sdk);
    expect(names.filter((n) => /fake/i.test(n))).toEqual([]);
    expect(names).toContain("createBeepBeepClient");
  });

  test("bundling the entry point pulls in nothing from test/", async () => {
    const result = await Bun.build({
      entrypoints: [join(pkgDir, "src/index.ts")],
      target: "browser",
      conditions: ["beepbeep-source"],
      metafile: true,
    });
    expect(result.success).toBe(true);
    const inputs = Object.keys(result.metafile?.inputs ?? {});
    expect(inputs.length).toBeGreaterThan(0);
    expect(inputs.filter((i) => /fake-server|[\\/]test[\\/]/.test(i))).toEqual([]);
    const code = (await Promise.all(result.outputs.map((o) => o.text()))).join("\n");
    expect(code).not.toContain("Bun.serve");
  });

  test("src/ never imports from test/", () => {
    const offenders = readdirSync(join(pkgDir, "src"))
      .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
      .filter((f) =>
        /from\s+["'][^"']*(test\/|fake-server)/.test(readFileSync(join(pkgDir, "src", f), "utf8")),
      );
    expect(offenders).toEqual([]);
  });

  test("the build compiles src only, and emitted output has no fake server", () => {
    const tsconfig = JSON.parse(readFileSync(join(pkgDir, "tsconfig.json"), "utf8")) as {
      include: string[];
    };
    expect(tsconfig.include).toEqual(["src"]);
    const dist = join(pkgDir, "dist");
    if (existsSync(dist)) {
      const files = readdirSync(dist, { recursive: true }).map(String);
      expect(files.filter((f) => f.includes("fake-server"))).toEqual([]);
    }
  });
});
