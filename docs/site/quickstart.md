---

title: Quickstart
description: Install the SDK, build your UI against the mock client, then switch to a real server.
order: 3
---

# Quickstart

This page takes you from install to a live distance. You build against a mock first, so you need no server, no microphone and no second device until the end.

## Install

```sh
npm install @beep-beep/sdk
```

The package is ESM with type declarations. It depends on `@beep-beep/protocol` and `@beep-beep/dsp`, which install with it. Everything from `@beep-beep/protocol` is re-exported from `@beep-beep/sdk`, so you rarely import it directly.

## 1. Build your UI against the mock

`createMockClient()` has the same interface as the real client. It fakes a few other Peers in a room and answers `measure()` with a plausible Distance Matrix after realistic delays.

```ts
import { type BeepBeepClient, createMockClient } from "@beep-beep/sdk";

const client: BeepBeepClient = createMockClient({ otherPeers: 2 });
```

Annotating the variable as `BeepBeepClient` keeps you from using mock-only features by accident. See [mock controls](api.md#mock-client) when you want to test aborts, joins and drops.

## 2. Switch to the real client

When a server is available, change one line:

```ts
import { type BeepBeepClient, createBeepBeepClient } from "@beep-beep/sdk";

const client: BeepBeepClient = createBeepBeepClient({ serverUrl: "wss://example.com/ws" });
```

Browsers only give microphone access on HTTPS pages (and `localhost`), and an HTTPS page can only open `wss://` connections. Use a `wss://` server URL in production.

## 3. Unlock audio in a user gesture

Browsers block audio and the microphone until the user acts. Call `unlockAudio()` from a click or tap handler. It asks for microphone permission, starts the audio context and reports this device's sample rate to the server. A device only takes part in Rounds after that, as a Ready Peer.

```ts
import type { BeepBeepClient } from "@beep-beep/sdk";

function wireUnlock(client: BeepBeepClient, button: HTMLButtonElement): void {
  button.addEventListener("click", async () => {
    await client.unlockAudio();
    button.textContent = "Audio ready";
  });
}
```

Call it on every device, before the first `measure()`. If you call `create()` or `join()` first and unlock afterwards, the device becomes ready as soon as unlock finishes.

## 4. Create or join a Session

One device creates a Session and shows the join code. The others join with it.

```ts
import type { BeepBeepClient, BeepBeepSession } from "@beep-beep/sdk";

async function start(client: BeepBeepClient, code: string | null): Promise<BeepBeepSession> {
  const session = code
    ? await client.join(code, { name: "My phone" })
    : await client.create({ name: "My laptop" });
  console.log(`Session code: ${session.code}`);
  return session;
}
```

The code is six characters, for example `K7PX2M`. `join()` also takes `role: "observer"` for a device that only watches. Observers never play or record.

## 5. Listen for events

```ts
import type { BeepBeepSession } from "@beep-beep/sdk";

function watch(session: BeepBeepSession): void {
  session.on("peers", (peers) => {
    console.log(peers.map((p) => `${p.name} (${p.status})`).join(", "));
  });
  session.on("roundPhase", (phase) => {
    console.log(phase === "idle" ? "Done" : `Measuring: ${phase}`);
  });
  session.on("round", (result) => {
    for (const d of result.distances) {
      console.log(
        `${d.a} to ${d.b}: ${d.cm.toFixed(1)} cm (confidence ${d.confidence.toFixed(2)})`,
      );
    }
  });
  session.on("aborted", ({ reason, peerId }) => {
    console.warn(`Round aborted: ${reason}`, peerId);
  });
  session.on("error", (error) => {
    console.error(error.code, error.message);
  });
}
```

`session.on()` returns a function that removes the handler. The `round` event goes to every member of the Session, including Observers and devices that did not ask for the Round. That keeps every screen in sync.

## 6. Measure

```ts
import { type BeepBeepSession, RoundAbortedError } from "@beep-beep/sdk";

async function measureOnce(session: BeepBeepSession): Promise<void> {
  try {
    const result = await session.measure();
    // result.distances: every Pair Distance, in cm, with a Confidence from 0 to 1.
    // result.layout: relative positions in cm for 3 or more Peers, otherwise null.
    console.log(result.distances, result.layout);
  } catch (error) {
    if (error instanceof RoundAbortedError) {
      console.warn(`Round aborted: ${error.reason}`);
      return;
    }
    throw error;
  }
}
```

The Round needs at least two Ready Peers. See [Errors](api.md#errors) for what can go wrong and what to tell the user.

### Repeat and combine

One Round can be thrown off by a reflection or a noise burst. `measure({ repeats })` runs several Rounds back to back and combines them with a median. A pair whose Rounds disagree is rejected instead of averaged.

```ts
import type { BeepBeepSession } from "@beep-beep/sdk";

async function measureCarefully(session: BeepBeepSession): Promise<void> {
  const result = await session.measure({ repeats: 5 });
  for (const pair of result.pairs) {
    if (pair.cm === null) {
      console.log(`${pair.a} to ${pair.b}: rejected (${pair.agreeing} of ${pair.rounds} agree)`);
    } else {
      console.log(
        `${pair.a} to ${pair.b}: ${pair.cm.toFixed(1)} cm, spread ${pair.spreadCm.toFixed(1)} cm`,
      );
    }
  }
  console.log(`${result.rounds.length} Rounds, ${result.retries} retried`);
}
```

`result.distances` and `result.layout` hold the combined values, so you can render them the same way as a single Round. An aborted Round is skipped and retried while the retry budget lasts (`maxRetries`, which defaults to `repeats - 1`). `repeats` must be a whole number from 1 to 20. All options are in the [API reference](api.md#measureoptions).

## 7. Calibrate

Every device has a small distance between its speaker and its microphone, called the Self-offset. It is 0 by default. If you know the real distance between two devices, `calibrate()` measures it, solves the Self-offset of this device, and uses that value from then on.

```ts
import { type BeepBeepSession, CalibrationError } from "@beep-beep/sdk";

async function calibrateAgainst(session: BeepBeepSession, otherPeerId: string): Promise<void> {
  try {
    // The two devices are exactly 100 cm apart, with their speakers facing each other.
    const { selfOffsetCm } = await session.calibrate(otherPeerId, 100, { repeats: 3 });
    console.log(`Self-offset: ${selfOffsetCm.toFixed(1)} cm`);
  } catch (error) {
    if (error instanceof CalibrationError) {
      console.warn(error.message);
      return;
    }
    throw error;
  }
}
```

Place the devices at the known distance and keep them still. `calibrate()` throws `CalibrationError` if the result is impossible (below 0 cm or above 40 cm by default), and in that case it stores nothing. You can also set a value you know from the start with the `selfOffsetCm` client option. More in [Accuracy and devices](accuracy-and-devices.md#calibration-and-self-offset).

## 8. Smooth a live display

Repeated Rounds are noisy. A UI that measures all the time looks jumpy unless the values are smoothed. `createDistanceTracker()` keeps a median window, rejects outliers, and filters accepted values for every pair. It follows a pair that really moves.

```ts
import { type BeepBeepSession, createDistanceTracker } from "@beep-beep/sdk";

function track(session: BeepBeepSession): () => void {
  const tracker = createDistanceTracker();
  tracker.on("change", (pair) => {
    console.log(`${pair.a} to ${pair.b}: ${pair.smoothedCm.toFixed(1)} cm`);
  });
  tracker.on("stale", (pair) => {
    console.log(`${pair.a} to ${pair.b}: no recent measurement`);
  });
  const off = session.on("round", (result) => tracker.update(result));
  const timer = setInterval(() => tracker.sweep(), 1000);
  return () => {
    off();
    clearInterval(timer);
  };
}
```

Feed the tracker from the `round` event. Call `sweep()` on a timer so that pairs that stopped getting measurements are reported as stale. The tracker only smooths. To keep measuring, call `session.measure()` again after each Round finishes. Details are in [Accuracy and devices](accuracy-and-devices.md#continuous-measuring-and-smoothing).

## 9. Leave

```ts
import type { BeepBeepSession } from "@beep-beep/sdk";

async function done(session: BeepBeepSession): Promise<void> {
  await session.leave();
}
```
