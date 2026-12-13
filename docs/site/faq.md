---

title: FAQ
description: Short answers to common questions about BeepBeep SDK.
order: 7
---

# FAQ

## Do devices need the same sample rate?

No. Each device counts samples in its own recording and divides by its own sample rate, which it reports to the server. A 44.1 kHz phone and a 48 kHz laptop give correct distances.

## Do the devices need synchronized clocks?

No. A device only measures the time between two Chirps in its own recording. It never compares its clock with another device. See [How it works](how-it-works.md).

## Does it work through walls?

Not reliably. The method needs the direct sound to reach the microphone. A wall blocks it or weakens it, and the detector may find a reflection that took a longer path, which gives a distance that is too long. The Round then either aborts with `low-confidence` or returns a wrong value. Keep a line of sight between devices. We have not tested ranging through walls.

## How many devices can be in a Session?

There is no fixed limit in the SDK. The practical limit is time: a Round gives every Peer a Slot, and the server's default Slot is about 500 ms, so a Round takes roughly N × 500 ms. One Round of N Peers gives all N·(N−1)/2 pair distances. The design targets room-scale Sessions. Any limit on Session size is set by the server.

## How far apart can devices be?

The paper reports good accuracy up to about 4 m indoors. The project targets 0.5 to 3 m. Farther than that the Chirp gets quieter. `measure({ ... })` and the distance tracker drop distances above 10 m (1000 cm) as implausible by default. See [Accuracy and devices](accuracy-and-devices.md).

## Does it work on iPhones?

iOS Safari is best effort. The SDK asks for a play-and-record audio session so that silent mode and microphone use do not mute the Chirp, but we have not verified results on real iPhones. See [iOS Safari](accuracy-and-devices.md#ios-safari).

## Is the Chirp audible?

The default Chirp (2 to 6 kHz, 50 ms) is audible. The near-ultrasonic Chirp (17.5 to 20.5 kHz) is inaudible to most adults, but children and some adults may hear it. It needs hardware that works above 17.5 kHz, and some laptops do not. See [Choosing a Chirp](accuracy-and-devices.md#choosing-a-chirp).

## Does audio leave the device?

No. Each device finds the Chirps in its own recording and sends only a Report to the server: sample positions, a Confidence for each, and the device's sample rate. The recording stays in the browser, in memory, and is not stored or sent. Note that after `unlockAudio()` the browser's microphone permission and indicator stay on for the page, although the SDK only keeps audio while a Round runs.

## What does the server know about me?

Display names, Session membership, each device's sample rate and Self-offset, and the Reports and distances of Rounds. Anyone who has the join code can join the Session and receive every `round` event. There is no authentication in the protocol, so do not treat the code as a secret. What the server logs or keeps is up to whoever runs it.

## What about battery?

We have not measured battery use. The microphone stream stays open after `unlockAudio()`, and each Round plays one short Chirp per device. A page that measures in a loop will use more power than one that measures on demand.

## Why did my Round abort?

The reason is on `RoundAbortedError.reason`, and in the `aborted` event.

| Reason               | Likely cause and what to try                                                                                                                                                                                                |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `low-confidence`     | A Chirp was too quiet or drowned in noise, or a device is blocked. Raise the volume, face the speakers, clear the path, reduce noise. If it only happens on one laptop with the near-ultrasonic Chirp, use the audible one. |
| `detection-count`    | A device found too many or too few Chirps. Often caused by loud background noise or a second Round's sound nearby. Retry in a quieter place.                                                                                |
| `arming-timeout`     | A device did not start recording in time. It may be locked, in the background or slow. Keep every page open and in the foreground.                                                                                          |
| `collecting-timeout` | A device did not send its Report in time. Same causes as above, or a slow network.                                                                                                                                          |
| `peer-dropped`       | A device disconnected or left during the Round. `peerId` says which. Retry once it has reconnected.                                                                                                                         |

`measure({ repeats })` skips aborted Rounds and tries again within its retry budget, so a single bad Round does not fail the call.

## `measure()` failed with an error that is not an abort. Why?

Check the `BeepBeepError` code. `not-enough-peers` means fewer than two devices have unlocked audio. `busy` means a Round is already running. `forbidden` means an Observer asked for a Round. An `internal` error with a message about missing samples means the browser lost part of the recording during the Round, so sample counts would have been wrong. Retry. See [Errors](api.md#errors).

## Why are distances a few cm off?

If they read too short, most likely the Self-offset: every device has a gap between its speaker and microphone, and the default is 0, which shortens every distance by the average of the two gaps. Calibrate at a known distance, or set `selfOffsetCm`. See [Calibration and Self-offset](accuracy-and-devices.md#calibration-and-self-offset). If they read too long, check how the true distance was measured (speaker to microphone, not device edges) and that the devices see each other directly: an echo taken for the direct sound always adds distance. Temperature also matters a little: set `speedOfSound` if the room is not near 20 °C.

## Can I use it without a server?

For development, yes: `createMockClient()` needs no server and no second device. For real measurements, no. Devices need a server to coordinate Rounds and to turn Reports into distances. See [Protocol](protocol.md) if you want to write your own.

## Does it work in Node or in a native app?

`@beep-beep/protocol` and `@beep-beep/dsp` run anywhere, including Node and Bun. `@beep-beep/sdk` is a browser client and needs Web Audio, a microphone and a `WebSocket`.
