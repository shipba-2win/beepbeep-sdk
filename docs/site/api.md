---

title: API reference
description: The public API of @beep-beep/sdk: client, session, errors, measure options, tracker and mock.
order: 4
---

# API reference

Everything below is exported from `@beep-beep/sdk`. Terms such as Session, Peer and Round are defined in the [glossary](https://github.com/shipba-2win/beepbeep-sdk/blob/main/GLOSSARY.md).

## Clients

```ts
import { type BeepBeepClient, createBeepBeepClient, createMockClient } from "@beep-beep/sdk";
```

### `createBeepBeepClient(options)`

Creates the real client. It connects to the server when you call `create()` or `join()`, not before.

| Option         | Type                        | Default | Meaning                                                              |
| -------------- | --------------------------- | ------- | -------------------------------------------------------------------- |
| `serverUrl`    | `string`                    | none    | WebSocket URL of the server, for example `wss://example.com/ws`.     |
| `selfOffsetCm` | `number`                    | `0`     | Distance between this device's speaker and microphone, in cm.        |
| `speedOfSound` | `number`                    | `343`   | Speed of sound in m/s. About 343 at 20 °C.                           |
| `reconnect`    | `false \| ReconnectOptions` | on      | Reconnect and resume after a drop. `false` closes on the first drop. |

`ReconnectOptions`:

| Field            | Default | Meaning                                                      |
| ---------------- | ------- | ------------------------------------------------------------ |
| `maxAttempts`    | `10`    | Attempts per drop before giving up. `0` turns reconnect off. |
| `initialDelayMs` | `500`   | Wait before the first attempt.                               |
| `maxDelayMs`     | `5000`  | Upper bound for the wait between attempts.                   |
| `factor`         | `2`     | Multiplier applied to the wait after each failed attempt.    |

The SDK does not know how long the server holds a seat. It keeps retrying until the server refuses to resume or `maxAttempts` is reached.

`createBeepBeepClient` also takes an optional second argument, `BeepBeepClientDependencies` (`WebSocket`, `audio`), meant for tests. Most apps never pass it.

### `BeepBeepClient`

| Method                        | Returns                    | Meaning                                                                                                              |
| ----------------------------- | -------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `unlockAudio()`               | `Promise<void>`            | Unlocks playback and microphone. Call from a click or tap handler.                                                   |
| `create({ name, chirp? })`    | `Promise<BeepBeepSession>` | Creates a Session and joins it as a Peer. `chirp` is a `ChirpSpec`. The server uses its default if you leave it out. |
| `join(code, { name, role? })` | `Promise<BeepBeepSession>` | Joins by 6-character code. `role` is `"peer"` (default) or `"observer"`.                                             |

A `ChirpSpec` is fixed when the Session is created. To change it, create a new Session.

## Session

`BeepBeepSession` properties:

| Property     | Type                   | Meaning                                                |
| ------------ | ---------------------- | ------------------------------------------------------ |
| `code`       | `SessionCode`          | Join code to share.                                    |
| `self`       | `Peer`                 | This device as a member.                               |
| `peers`      | `readonly Peer[]`      | All members, including this one, in join order.        |
| `chirp`      | `ChirpSpec`            | The Session's Chirp Spec.                              |
| `connection` | `ConnectionState`      | `connecting`, `connected`, `reconnecting` or `closed`. |
| `roundPhase` | `RoundPhase \| "idle"` | `arming`, `emitting`, `collecting` or `idle`.          |

### Events

`session.on(event, handler)` returns a function that removes the handler.

| Event        | Payload                | Fires when                                                                          |
| ------------ | ---------------------- | ----------------------------------------------------------------------------------- |
| `peers`      | `readonly Peer[]`      | Someone joined, left, became ready or disconnected.                                 |
| `state`      | `ConnectionState`      | The connection changed. After a drop: `reconnecting`, then `connected` or `closed`. |
| `roundPhase` | `RoundPhase \| "idle"` | A Round started, changed phase or finished.                                         |
| `round`      | `RoundResult`          | A Round completed. Every member gets it, whoever asked.                             |
| `aborted`    | `RoundAborted`         | A Round was aborted. Every member gets it.                                          |
| `error`      | `BeepBeepError`        | An error not tied to a pending call, such as a failed resume.                       |

The `round` event always carries the result of a single Round, even when you called `measure({ repeats })`. Use the return value of `measure()` for the combined result.

### Methods

```ts
import type { BeepBeepSession } from "@beep-beep/sdk";

async function methods(session: BeepBeepSession, otherPeerId: string): Promise<void> {
  const single = await session.measure(); // RoundResult
  const combined = await session.measure({ repeats: 3 }); // RepeatedMeasureResult
  const { selfOffsetCm } = await session.calibrate(otherPeerId, 100);
  console.log(single.distances.length, combined.pairs.length, selfOffsetCm);
  await session.leave();
}
```

- `measure()` runs one Round and resolves with its `RoundResult`.
- `measure(options)` runs `options.repeats` Rounds (default 1) and resolves with a `RepeatedMeasureResult`. See [`MeasureOptions`](#measureoptions).
- `calibrate(peerId, knownDistanceCm, options?)` runs a Round against `peerId`, solves this device's Self-offset, stores it and announces it to the server. `options` is `CalibrateOptions`, which extends `MeasureOptions` with `maxSelfOffsetCm` (default 40). With `repeats`, the Self-offset is solved from the combined distance, and the call rejects if the Rounds do not agree on that pair. Observers cannot calibrate. `knownDistanceCm` must be positive, and `peerId` must be another member of the Session.
- `leave()` leaves the Session and closes the connection.

Only one `measure()` can run at a time. A second call rejects with `BeepBeepError` code `busy`.

### Results

`RoundResult` (from `@beep-beep/protocol`):

| Field         | Meaning                                                                                   |
| ------------- | ----------------------------------------------------------------------------------------- |
| `roundId`     | Id of the Round.                                                                          |
| `order`       | Peer ids in Slot order.                                                                   |
| `distances`   | The Distance Matrix: one `PairDistance` `{ a, b, cm, confidence }` per pair.              |
| `layout`      | `Position[]` `{ peerId, x, y }` in cm, or `null` with fewer than 3 Peers.                 |
| `reports`     | The raw Reports (sample positions and Confidence) the distances came from. For debugging. |
| `completedAt` | Server time the Round finished, in ms since epoch.                                        |

The Layout is a relative map with no compass direction. The first Peer in `order` is at (0, 0), the second is on the +x axis, and the first Peer off that axis has y > 0. The frame changes when the Order changes, for example when a Peer joins.

## `MeasureOptions`

```ts
import type { MeasureOptions } from "@beep-beep/sdk";

const options: MeasureOptions = {
  repeats: 5,
  maxRetries: 2,
  toleranceCm: 3,
  minAgreeing: 2,
  consistency: { maxRangeCm: 1000, toleranceCm: 10 },
};
```

| Option        | Default       | Meaning                                                                                                                                                                                                                  |
| ------------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `repeats`     | `1`           | Rounds to run back to back and combine by median. A whole number from 1 to `MAX_REPEATS` (20). Anything else rejects with `invalid-message`.                                                                             |
| `maxRetries`  | `repeats - 1` | Aborted Rounds to skip and run again before giving up. When it runs out, the call rejects with the last abort.                                                                                                           |
| `toleranceCm` | `3`           | Rounds within this many cm of the median agree with it.                                                                                                                                                                  |
| `minAgreeing` | `2`           | Rounds that must agree for a pair to get a distance. Capped at the number of Rounds that measured the pair, so a single Round is never rejected for being alone.                                                         |
| `consistency` | on            | Drops Pair Distances that cannot be right before combining: beyond `maxRangeCm` (default 1000), or the longest side of an impossible triangle (3 or more Peers, `toleranceCm` default 10). `false` keeps every distance. |

`RepeatedMeasureResult` extends `RoundResult`:

| Field          | Meaning                                                                                     |
| -------------- | ------------------------------------------------------------------------------------------- |
| `distances`    | Combined Pair Distance of every pair that was not rejected, with the combined Confidence.   |
| `layout`       | Solved from the combined distances.                                                         |
| `pairs`        | Every pair, including rejected ones (`cm: null`), with `spreadCm`, `agreeing` and `rounds`. |
| `rounds`       | The Rounds that completed, in order.                                                        |
| `retries`      | Number of aborted Rounds that were skipped.                                                 |
| `inconsistent` | Per completed Round, the Pair Distances dropped as inconsistent.                            |

`roundId`, `order`, `reports` and `completedAt` come from the last Round.

## Errors

```ts
import { BeepBeepError, CalibrationError, RoundAbortedError } from "@beep-beep/sdk";

function explain(error: unknown): string {
  if (error instanceof RoundAbortedError) return `aborted: ${error.reason}`;
  if (error instanceof CalibrationError) return `calibration: ${error.solvedCm.toFixed(1)} cm`;
  if (error instanceof BeepBeepError) return `error: ${error.code}`;
  return "unknown";
}
```

### `BeepBeepError`

Has a `code`. Codes you may meet:

| Code                  | Meaning                                                                   |
| --------------------- | ------------------------------------------------------------------------- |
| `busy`                | A Round is already running.                                               |
| `not-enough-peers`    | Fewer than 2 Ready Peers.                                                 |
| `forbidden`           | The role cannot do this, for example an Observer asking for a Round.      |
| `session-not-found`   | No Session with that code, or it expired.                                 |
| `already-in-session`  | Already in a Session.                                                     |
| `peer-not-found`      | No such Peer in the Session.                                              |
| `resume-failed`       | The server refused to resume a seat after a reconnect.                    |
| `invalid-message`     | Bad input, such as an invalid `repeats` or a non-positive known distance. |
| `unsupported-version` | The server does not support this protocol version.                        |
| `internal`            | Client-side or unexpected failures, with a message. See below.            |

The full list is the `ErrorCode` enum in `@beep-beep/protocol`. Two cases of `internal` are worth knowing. If the microphone lost samples during a Round, `measure()` rejects with a message that says where the recording broke, because sample counting would be wrong. If the connection drops during your own `measure()`, it rejects with `Connection lost during the Round`.

### `RoundAbortedError`

Thrown by `measure()` and `calibrate()` when a Round aborts. It has `roundId`, `reason` and `peerId` (the Peer that caused it, or `null`).

| `reason`             | Meaning                                                                                                 |
| -------------------- | ------------------------------------------------------------------------------------------------------- |
| `low-confidence`     | A Detection was below the server's Confidence threshold. A Chirp was too quiet, too noisy or not heard. |
| `detection-count`    | A Report did not contain exactly one Detection per Emitter.                                             |
| `arming-timeout`     | Not every Peer confirmed that it was recording in time.                                                 |
| `collecting-timeout` | Not every Peer sent its Report in time.                                                                 |
| `peer-dropped`       | A Peer disconnected or left during the Round.                                                           |

`peerId` points at the Peer behind the abort when the server can tell. See [FAQ](faq.md#why-did-my-round-abort) for what to do about each reason.

### `CalibrationError`

Extends `BeepBeepError` (code `internal`). Thrown by `calibrate()` when the solved Self-offset is below 0 or above `maxSelfOffsetCm`. Nothing is stored or announced. Fields: `solvedCm`, `measuredCm`, `knownDistanceCm`, `maxSelfOffsetCm`. Usual causes: the devices moved, the known distance was wrong, or a Chirp was misdetected.

## Distance tracker

```ts
import { createDistanceTracker, type DistanceTrackerOptions } from "@beep-beep/sdk";

const options: DistanceTrackerOptions = { windowSize: 7, staleAfterMs: 5000 };
const tracker = createDistanceTracker(options);
```

`createDistanceTracker(options?)` returns a `DistanceTracker`. It is pure, with no I/O and no connection to a session. It smooths the raw distance of each pair across Rounds.

| Option               | Default    | Meaning                                                                                                                             |
| -------------------- | ---------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `windowSize`         | `7`        | Accepted raw values kept per pair for the median and spread (at least 3).                                                           |
| `minGateCm`          | `5`        | An outlier is farther than `max(minGateCm, gateSpreads * spread)` from the median.                                                  |
| `gateSpreads`        | `3`        | Gate width in spreads (robust standard deviations of the window).                                                                   |
| `followRounds`       | `3`        | This many consecutive rejected values that agree with each other are taken as a real move, and the pair jumps to them (at least 2). |
| `measurementNoiseCm` | `2`        | Expected noise of one raw distance (1 sigma), in cm.                                                                                |
| `processNoiseCm`     | `0.25`     | How far a moving device may drift between Rounds (1 sigma), in cm. Raise it for moving devices.                                     |
| `staleAfterMs`       | `5000`     | A pair is stale after this long without an accepted value.                                                                          |
| `now`                | `Date.now` | Clock in ms. Injectable for tests.                                                                                                  |
| `consistency`        | on         | Ignore impossible Pair Distances before filtering. `false` takes every distance.                                                    |

Methods:

- `update(round, atMs?)` feeds one Round's `distances` and returns the `PairTrack` of each pair it contained.
- `get(a, b)` returns the `PairTrack` of one pair, or `undefined`.
- `pairs()` returns all pairs with fresh `ageMs` and `stale`.
- `sweep()` marks pairs that went stale and emits `stale` once for each. Call it on a timer in a live UI.
- `on("change" | "stale", handler)` returns a function that removes the handler. `change` fires when a pair's smoothed distance changes.
- `reset(a?, b?)` forgets one pair, or all pairs without arguments.

A `PairTrack` has `a`, `b`, `smoothedCm`, `lastRawCm`, `spreadCm`, `samples`, `rejected`, `ageMs` and `stale`. While a pair is stale, `smoothedCm` keeps its last value and is not live.

## Mock client

```ts
import { createMockClient, type MockBeepBeepClient } from "@beep-beep/sdk";

const client: MockBeepBeepClient = createMockClient({ otherPeers: 3, seed: 42, noiseCm: 1 });
```

`createMockClient(options?)` returns a `MockBeepBeepClient`: a `BeepBeepClient` plus `simulate` controls. Fake Peers sit at positions in a square room. The Distance Matrix and Layout are consistent with those positions, plus noise.

| Option         | Default | Meaning                                                                    |
| -------------- | ------- | -------------------------------------------------------------------------- |
| `otherPeers`   | `2`     | Fake Peers present in every Session you create or join.                    |
| `latencyMs`    | `30`    | Simulated one-way server latency.                                          |
| `slotMs`       | `500`   | Slot length. A Round takes about `peers × slotMs`.                         |
| `noiseCm`      | `1.5`   | Standard deviation of distance error.                                      |
| `roomCm`       | `300`   | Size of the square room.                                                   |
| `seed`         | random  | Repeatable positions and noise.                                            |
| `speedOfSound` | `343`   | Speed of sound in m/s.                                                     |
| `selfOffsetCm` | `0`     | This device's Self-offset.                                                 |
| `strictJoin`   | `false` | Reject `join()` with `session-not-found` for codes the mock never created. |

`client.simulate` (`MockControls`):

```ts
import type { MockBeepBeepClient } from "@beep-beep/sdk";

function drive(client: MockBeepBeepClient): void {
  client.simulate.abortNextRound("low-confidence"); // next measure() rejects
  const peer = client.simulate.addPeer("Tablet"); // a member joins
  client.simulate.movePeer(peer.id, 120, 80); // true position in cm
  console.log(client.simulate.positions());
  client.simulate.removePeer(peer.id); // aborts a running Round with peer-dropped
  client.simulate.dropConnection(2000); // reconnecting, then connected
}
```

- `abortNextRound(reason, peerId?)`: the next Round aborts with `reason`.
- `addPeer(name?, role?)` and `removePeer(peerId)`: members join and leave.
- `movePeer(peerId, x, y)` and `positions()`: set and read true positions, in cm.
- `dropConnection(ms)`: simulates a connection drop lasting `ms`. A running Round aborts with `peer-dropped`.

## Types, fixtures and presets from `@beep-beep/protocol`

`@beep-beep/sdk` re-exports everything from `@beep-beep/protocol`:

- Types and zod schemas: `Peer`, `PeerId`, `PeerRole`, `ChirpSpec`, `Detection`, `Report`, `PairDistance`, `Position`, `RoundPhase`, `RoundResult`, `RoundAborted`, `AbortReason`, `ErrorCode`, `SessionCode`, `SessionState`, `HealthResponse` and every wire message.
- `PROTOCOL_VERSION` and `ENDPOINTS` (`{ ws: "/ws", health: "/health" }`).
- `fixtures`: ready-made example data, for tests and storybooks.
- Chirp presets:

| Preset                       | Sweep                | Length | Fade  | Notes                                                               |
| ---------------------------- | -------------------- | ------ | ----- | ------------------------------------------------------------------- |
| `DEFAULT_CHIRP_SPEC`         | 2 kHz to 6 kHz       | 50 ms  | 5 ms  | Audible. Works on any hardware.                                     |
| `NEAR_ULTRASONIC_CHIRP_SPEC` | 17.5 kHz to 20.5 kHz | 100 ms | 10 ms | Inaudible to most adults. Some laptops roll off above about 18 kHz. |

```ts
import { createMockClient, fixtures, NEAR_ULTRASONIC_CHIRP_SPEC } from "@beep-beep/sdk";

const client = createMockClient();
await client.unlockAudio();
const session = await client.create({ name: "Laptop", chirp: NEAR_ULTRASONIC_CHIRP_SPEC });
console.log(session.chirp, fixtures.roundResult.distances);
```

See [Accuracy and devices](accuracy-and-devices.md#choosing-a-chirp) for how to pick one.

## Lower-level exports

These are for custom audio setups and tests: `AudioEngine`, `Recording`, `RecordedAudio`, `normalizeRecording`, `Discontinuity`, `createWebAudioEngine`, `webAudioEngine`, `WebAudioEngine`, `WebAudioEngineOptions`, `WebAudioUnlockResult`, `MicSettings` and `WebSocketConstructor`. The Web Audio engine turns off echo cancellation, noise suppression and auto gain on the microphone, and `MicSettings` reports what the browser really applied.

## Coming soon

These are being added and are not in the current release:

- Round subsets: `measure({ peers })`, to measure only some of the Peers in a Session.
- Partial results: `round.result.dropped`, to return the pairs that worked when some Peers did not.
- Pair-bias calibration, for a bias that a per-device Self-offset cannot remove.
- A `detection` client option, to tune how Chirps are detected.
