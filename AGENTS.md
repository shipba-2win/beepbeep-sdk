# AGENTS.md

BeepBeep SDK: browser acoustic ranging (BeepBeep two-way ranging, MSRA 2007) between phones and laptops. This repo holds the wire contract, the math and the browser client: `packages/protocol`, `packages/dsp`, `packages/sdk`. The server and the demos live in other repos (ADR 0006). The only server code here is the fake server inside the SDK tests; it is never exported or shipped.

## Conventions

- **Runtime/tooling**: Bun workspaces. Run `bun run lint`, `bun run typecheck` (`tsc -b` project references), `bun run test` (`bun test`), `bun run build`. Biome for lint/format (`bun run format` to fix).
- **Commits**: Conventional Commits, enforced by commitlint (lefthook `commit-msg` hook locally, CI on PRs). Scopes: `dsp`, `protocol`, `sdk`, `ci`, `repo`, `deps`. Scope is optional.
- **Branches**: `<type>/<issue#>-<slug>`, e.g. `feat/12-matched-filter`.
- **PRs**: squash merge only; the PR title becomes the commit on `main`, so it must be a conventional commit. Body includes `Closes #N`. CI must be green.
- **Shared types**: every wire message and data structure is defined once as a zod schema in `packages/protocol`. Don't redeclare them elsewhere.
- **Contract changes**: `protocol` is what the server repo builds against. Any breaking message change bumps `PROTOCOL_VERSION` and needs a matching change in the server repo.

## Agent skills

### Issue tracker

Issues and specs live in GitHub Issues on `shipba-2win/beepbeep-sdk`, managed with `gh`. See `docs/agents/issue-tracker.md`.

### Triage labels

Default five-role vocabulary (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`), plus `stretch` for nice-to-have work. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.
