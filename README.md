# beepbeep-sdk

Browser-based acoustic ranging SDK: measures cm-level relative distances between phones and laptops using chirps (BeepBeep two-way ranging). No clock sync, no native app, Web Audio only.

This repo holds the wire contract (`@beep-beep/protocol`), the pure math (`@beep-beep/dsp`) and the browser client (`@beep-beep/sdk`). The server lives in a separate repo and builds on `protocol` and `dsp` ([ADR 0006](docs/adr/0006-server-lives-in-a-separate-repo.md)).

## Packages

| Package                                    | For                                              |
| ------------------------------------------ | ------------------------------------------------ |
| [`@beep-beep/sdk`](packages/sdk)           | Browser client and mock client (demo developers) |
| [`@beep-beep/protocol`](packages/protocol) | Wire schemas and types (server and clients)      |
| [`@beep-beep/dsp`](packages/dsp)           | Pure DSP and distance math (server and clients)  |

They are published to the public npm registry under the `@beep-beep` scope ([ADR 0007](docs/adr/0007-publish-to-npm-under-the-beep-beep-scope.md)). Each ships ESM JavaScript and `.d.ts` files from `dist/` only.

## Development

```sh
bun install
bun run lint && bun run typecheck && bun run test && bun run build
bun run check:pack     # tarballs contain only dist, README and package.json
bun run check:install  # install the tarballs into temp projects and import them
```

Nothing needs building before tests. Each package's `exports` has a `beepbeep-source` condition pointing at `src/index.ts`, listed before `types` and `import` (which point at `dist/`). `bun run test` passes `--conditions=beepbeep-source`, so tests import the other packages' TypeScript source; a bare `bun test` doesn't, so use `bun run test`. The playground's dev server resolves `@beep-beep/*` to source through `scripts/workspace-source-plugin.ts` (`[serve.static]` in `bunfig.toml`). `tsc -b` ignores the condition and builds each package's `.d.ts` in reference order. Consumers never set `beepbeep-source`, so they get `dist/`.

## Versioning

The three packages share one version and release together. The version follows the wire protocol:

- A breaking message change bumps `PROTOCOL_VERSION` in `packages/protocol/src/domain.ts` and the **major** version of all three packages, and needs a matching change in the server repo.
- A backwards-compatible addition (new optional field, new export) is a **minor** bump; a fix is a **patch** bump.
- While the version is `0.x`, a breaking change bumps the **minor** version instead.

## Releasing

Releases are published by CI ([`release.yml`](.github/workflows/release.yml)) when a `v*` tag is pushed. Pushing the tag publishes to npm and cannot be undone, so do it only from a green `main`.

1. Set the new version in `packages/protocol`, `packages/dsp` and `packages/sdk` (`package.json`), all to the same value. If the change is breaking, bump `PROTOCOL_VERSION` too. Open a PR titled `chore(repo): release vX.Y.Z` and merge it.
2. From the merged `main`, tag and push: `git tag vX.Y.Z && git push origin vX.Y.Z`.
3. The workflow runs lint, typecheck, test, build, `check:pack` and `check:install`, then publishes `protocol`, `dsp` and `sdk` in that order with npm provenance. It fails if the tag differs from any package version. Versions already on npm are skipped, so a failed run can be re-run.
4. Tags with a suffix (`v1.0.0-rc.1`) publish under the `next` dist-tag; others under `latest`.

One-time setup (a human with admin rights): create an npm automation access token that can publish to the `beep-beep` organisation, and add it as the `NPM_TOKEN` repository secret.

## License

MIT, see [LICENSE](LICENSE).
