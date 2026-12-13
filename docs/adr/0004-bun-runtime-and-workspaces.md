# Bun for runtime, workspaces and tests

The server runs on Bun using `Bun.serve`'s built-in WebSocket support, and the monorepo uses Bun workspaces and `bun test`. This removes the `ws`, test-runner and build-tool dependencies and makes TypeScript run directly, which matters most under a 6-hour hackathon. It ties deployment to hosts that can run Bun (or a container); the browser SDK itself has no Bun dependency.

## Considered Options

- **pnpm + Node + `ws` + Vitest**: rejected for setup time; it remains the fallback if a deploy target can't run Bun.
