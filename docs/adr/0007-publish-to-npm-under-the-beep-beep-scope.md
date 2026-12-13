# Publish protocol, dsp and sdk to npm under the @beep-beep scope

`@beep-beep/protocol`, `@beep-beep/dsp` and `@beep-beep/sdk` are published to the public npm registry under the `@beep-beep` scope, owned by the `beep-beep` npm organisation. The scope is `@beep-beep` rather than `@beepbeep` because the `beepbeep` npm organisation belongs to someone else. The server repo (ADR 0006) and the demo team install them like any other dependency, with no local checkout and no registry credentials. CI publishes them on a release tag using an `NPM_TOKEN` repo secret, with npm provenance. All three packages share one version number (they release together), and a breaking message change bumps `PROTOCOL_VERSION` and the major version.

Packages ship ESM JavaScript (bundled per package with `bun build`, dependencies external) and `.d.ts` files from `tsc`, only under `dist/`. Tests, the fake server and the simulated room never reach a tarball; CI packs every package and fails on any path outside an allowlist.

## Considered Options

- **GitHub Packages**: rejected; it needs a token with `read:packages` even to install, which the server repo and demo team would each have to set up and rotate. Public npm needs none.
- **Git dependencies on this repo**: rejected; it needs the monorepo layout and a build step in every consumer.
- **The `@beepbeep` scope**: not available; the `beepbeep` npm organisation is taken by someone else. The packages were renamed from `@beepbeep/*` to `@beep-beep/*` before the first release, so nothing was ever published under the old names.
- **Unscoped names**: rejected; three related packages read better under one scope, and a scope keeps names like `dsp` from colliding.

## Consequences

- Before the first release a human must create an automation token that can publish to the `beep-beep` organisation and store it as the `NPM_TOKEN` repo secret.
- The packages are MIT licensed; the root `LICENSE` is copied into each tarball.
- Published versions are immutable. A mistaken release is fixed by publishing a new version and deprecating the old one.
- Published `exports` resolve to `dist`. In the repo, tests opt into a `beepbeep-source` export condition that points at `src`, so they run on a clean checkout without a build. The condition stays in the published manifest, pointing at a file that isn't shipped; no consumer sets it.
