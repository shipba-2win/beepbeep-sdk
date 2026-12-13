# @beep-beep/sdk

Browser client for BeepBeep acoustic ranging. Terms (Session, Peer, Round, Chirp, ...) are defined in [`GLOSSARY.md`](../../GLOSSARY.md).

## Install

```sh
npm install @beep-beep/sdk   # or: bun add @beep-beep/sdk
```

The package is ESM with type declarations. It depends on `@beep-beep/protocol` and `@beep-beep/dsp`, which install with it.

## Use the mock

```ts
import { createMockClient, type BeepBeepClient } from "@beep-beep/sdk";

const client: BeepBeepClient = createMockClient({ otherPeers: 2 });
// later: const client = createBeepBeepClient({ serverUrl: "wss://.../ws" });

button.onclick = async () => {
  await client.unlockAudio(); // must run inside a user gesture
  const session = await client.create({ name: "My laptop" }); // or client.join("K7PX2M", { name })

  session.on("peers", (peers) => render(peers));
  session.on("roundPhase", (phase) => showSpinner(phase !== "idle"));
  session.on("round", (result) => drawDistances(result.distances)); // every member gets this
  session.on("aborted", ({ reason }) => toast(`Measurement failed: ${reason}`));

  const result = await session.measure();
  // result.distances: [{ a: "p_...", b: "p_...", cm: 118.3, confidence: 0.94 }, ...]
  // result.layout (3+ Peers, else null): [{ peerId: "p_...", x: 0, y: 0 }, { peerId, x: 118.3, y: 0 }, ...]
};
```

`result.layout` is a relative map in cm: the first Peer in `result.order` is at (0, 0), the second on the +x axis, and the first Peer off that axis has y > 0. It has no compass direction, so rotate or mirror it in your UI if you need to. In the mock it is the true geometry in that frame.

### Mock options and controls

| Option       | Default |                                                        |
| ------------ | ------- | ------------------------------------------------------ |
| `otherPeers` | 2       | Fake Peers present in every Session you create or join |
| `latencyMs`  | 30      | Simulated one-way server latency                       |
| `slotMs`     | 500     | Slot length; a Round takes about `peers × slotMs`      |
| `noiseCm`    | 1.5     | Std. dev. of distance error                            |
| `roomCm`     | 300     | Fake Peers are placed in a square room this size       |
| `seed`       | random  | Repeatable positions and noise                         |

`client.simulate` drives the mock from your UI or tests:

- `setDeaf(id, deaf?)`: a deaf Peer's pairs are dropped (`low-confidence`); the Round aborts if none remain
- `abortNextRound(reason, peerId?)`: the next `measure()` rejects with `RoundAbortedError`
- `addPeer(name?, role?)` / `removePeer(id)`: members join and leave (removing during a Round aborts it with `peer-dropped`)
- `movePeer(id, x, y)` / `positions()`: set and read true positions in cm
- `dropConnection(ms)`: `state` goes `reconnecting` then `connected`; a running Round aborts

## API

- `client.unlockAudio()`: unlock audio and mic; call from a click/tap handler.
- `client.create({ name, chirp? })` / `client.join(code, { name, role? })` → `BeepBeepSession`
- `session.code`, `session.self`, `session.peers`, `session.chirp`, `session.connection`, `session.roundPhase`
- `session.on(event, handler)` → unsubscribe function. Events: `peers`, `state`, `roundPhase`, `round`, `aborted`, `error`
- `session.measure()` → `Promise<RoundResult>`. `session.measure({ peers: [idA, idB], repeats? })` runs the Round over only those Peers (at least 2 Ready Peers of the Session; you need not be one of them), so a device that can't hear the others can't break it.
- `session.calibrate(peerId, knownDistanceCm)` → `Promise<{ selfOffsetCm }>`. Its Rounds run over you and `peerId` only. `calibrate(peerId, cm, { mode: "pair-bias" })` → `Promise<{ pairBiasCm }>` learns a signed correction for that pair instead (see "Partial results and pair bias").
- `session.pairBiasCm()` → the pair bias this client applies, keyed by `pairBiasKey(a, b)`
- `session.leave()`

Errors are `BeepBeepError` (with `code`: `busy`, `not-enough-peers`, `forbidden`, `session-not-found`, ...) or `RoundAbortedError` (with `reason`: `low-confidence`, `detection-count`, `arming-timeout`, `collecting-timeout`, `peer-dropped`).

## Partial results and pair bias

When a Peer can't hear another (a laptop missing a phone's near-ultrasonic Chirp), the server leaves the affected pairs out instead of aborting the Round. `result.distances` holds the pairs it measured and `result.dropped` the others, `[{ a, b, reason }]` with `reason` `low-confidence`, `missing-detection` or `inconsistent`. `result.layout` covers the Peers that still have a pair, and is `null` with fewer than 3. The Round aborts only if no pair is left. Repeated `measure({ repeats })` results list in `dropped` the pairs no Round measured.

Pair bias is a signed correction in cm for one pair of devices, for a constant error that a Self-offset (never negative) can't express. `calibrate(peerId, knownCm, { mode: "pair-bias" })` stores `known − measured` for the pair, and the client adds it to that pair in every `round` event and `measure()` result, before the consistency checks and the tracker. Pass a saved table with the `pairBiasCm` client option:

```ts
const client = createBeepBeepClient({ serverUrl, pairBiasCm: { [pairBiasKey(idA, idB)]: -6 } });
const { pairBiasCm } = await session.calibrate(idB, 150, { mode: "pair-bias", repeats: 3 });
session.pairBiasCm(); // { "<idA>|<idB>": -6.2 }  (ids sorted, joined with "|")
```

Pair bias is client-side only: the server and the other devices see uncorrected distances unless they use the same table. Peer ids change between Sessions, so a table only fits the Peers it was learned for.

## Types and fixtures

Everything from `@beep-beep/protocol` is re-exported: zod schemas and types (`Peer`, `ChirpSpec`, `RoundResult`, `PairDistance`, `Position`, `Report`, `Detection`, `SessionState`, every wire message), `DEFAULT_CHIRP_SPEC`, `NEAR_ULTRASONIC_CHIRP_SPEC`, `ENDPOINTS`, and `fixtures`:

```ts
import { fixtures } from "@beep-beep/sdk";
fixtures.sessionState; // 3 Peers + 1 Observer
fixtures.roundResult; // consistent 3-Peer Round (reports + distances + layout)
fixtures.roundAborted;
fixtures.serverMessages; // one example of every server -> client message
fixtures.clientMessages; // one example of every client -> server message
```

## Server endpoints

- `GET /health` → `HealthResponse` `{ status, uptimeS, sessions, peers, protocolVersion }`
- `WS /ws`: JSON messages, see `ClientMessage` / `ServerMessage` in `@beep-beep/protocol`. Flow: `hello` → `welcome`, then `session.create` or `session.join` → `session.state` broadcasts; Rounds run `round.start` → `round.emit` (to each Emitter) → `round.stop` → `round.result` or `round.aborted`.

## Reconnect and resume (real client)

If the WebSocket drops, `createBeepBeepClient` reconnects with exponential backoff and resumes the same seat by sending `hello {resumeToken}`. `session.on("state", ...)` goes `reconnecting`, then `connected`; the Peer id and Session are unchanged. If the server refuses to resume (`resume-failed`), or attempts run out, the session emits an `error` event and `state` goes `closed`. If the server closes the socket with `CLOSE_CODES.seatResumedElsewhere` (4001), another connection has resumed this seat, so the client doesn't reconnect: it emits a `resume-failed` error and goes `closed`. A running `measure()` rejects when its own connection drops, and with `RoundAbortedError` (`peer-dropped`) when another member drops.

Server messages of a type the client doesn't know (additions from a newer server) are ignored. A malformed message of a known type is still an `invalid-message` error.

```ts
createBeepBeepClient({
  serverUrl,
  reconnect: { initialDelayMs: 500, maxDelayMs: 5000, factor: 2, maxAttempts: 10 }, // these are the defaults
  // reconnect: false, // close on the first drop instead
});
```

The SDK doesn't know how long the server holds a seat. It keeps retrying until the server answers `resume-failed` or `maxAttempts` is reached, so raise `maxAttempts` if your server's grace period is long.
