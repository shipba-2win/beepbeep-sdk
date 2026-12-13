# The server lives in a separate repo

This repo ships the wire contract (`@beep-beep/protocol`), the pure math (`@beep-beep/dsp`) and the browser client (`@beep-beep/sdk`). The server lives in its own repo. It implements the server side of the protocol: Sessions, resume, the Round state machine and its abort rules, `/health`, logs and deployment. It imports `protocol` and `dsp` from this repo, so the wire shapes and the distance and Layout math have one implementation. ADR 0001 still holds: the server computes distances and the Layout, using `@beep-beep/dsp`.

## Considered Options

- **Keep the server in this monorepo**: rejected; the server has its own owners, deploy cycle and runtime choices, and keeping it here mixes client and server work in one set of issues.
- **Server reimplements the contract and math from a written spec**: rejected; two copies of the zod schemas and the BeepBeep formula would drift.

## Consequences

- `protocol` and `dsp` must be published as packages (#15) before the server repo can build against them.
- The protocol is a cross-repo contract. Breaking message changes bump `PROTOCOL_VERSION` and need a matching server release.
- SDK tests can't use the real server. They run against a small fake server inside the SDK tests that follows the protocol and uses `@beep-beep/dsp` for results. It is never exported or shipped, and it is not a reference server.
- Server-side defaults in the PRD (timeouts, Slot length, Confidence threshold, Session expiry, resume grace period) are the server repo's to own; the SDK must not rely on their exact values.
- ADR 0003 and the server half of ADR 0004 now belong to the server repo.
