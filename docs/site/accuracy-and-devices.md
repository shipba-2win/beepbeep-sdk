---

title: Accuracy and devices
description: What accuracy to expect, which Chirp to use, how to calibrate, and how to place devices.
order: 5
---

# Accuracy and devices

This page separates what is known from what is not. Where something has not been verified on real devices, it says so.

## What accuracy to expect

**The paper.** The original BeepBeep system was tested indoors and reported errors of about 1 to 2 cm at distances up to roughly 4 m ([Peng et al., SenSys 2007](how-it-works.md#reference)). That was native code on 2007-era mobile devices.

**This SDK.** It uses the same method in a browser. We have not published accuracy measurements for the SDK on real devices, so we do not make a claim. The project's goal is within ±5 cm at 0.5 to 3 m in a normal room, on desktop Chrome and Android Chrome. Safari is best effort. Treat that as a target and not a measured result.

What we do test:

- The math (`@beep-beep/dsp`) is tested on synthetic recordings and recovers distances to within about 1 cm, including devices with different sample rates.
- The SDK is tested end to end against a simulated room, including aborts and reconnects.
- The real microphone and speaker path (`createWebAudioEngine`) is not covered by automated tests. It is checked by hand with the dev playground in the repository.

**Why a browser is harder than native code.** The browser gives you less control over audio:

- Audio can be processed before you see it. The SDK asks the browser to turn off echo cancellation, noise suppression and auto gain, but a browser may ignore the request. `MicSettings` (from `createWebAudioEngine().unlock()`) reports what was actually applied.
- Sample counting needs a recording with no missing samples. In Chrome the SDK reads the microphone with timestamps and checks for gaps. In other browsers it uses an AudioWorklet and a coarser check. If it finds missing or repeated samples between the Chirps, the call rejects instead of returning a distance that would be wrong.
- Devices differ in microphone and speaker quality, in the volume they reach, and in how much they distort high frequencies.

**What lowers accuracy.** Echoes, noise at the Chirp's frequencies, a blocked path between devices, a quiet speaker, and moving devices during a Round. A Round takes about N × 500 ms (the server decides the Slot length), so devices that move during it add error.

## Choosing a Chirp

| Preset                       | Band             | Length | Who can hear it                        | Hardware needed                                  |
| ---------------------------- | ---------------- | ------ | -------------------------------------- | ------------------------------------------------ |
| `DEFAULT_CHIRP_SPEC`         | 2 to 6 kHz       | 50 ms  | Everyone. It is a short audible chirp. | Any speaker and microphone.                      |
| `NEAR_ULTRASONIC_CHIRP_SPEC` | 17.5 to 20.5 kHz | 100 ms | Most adults cannot. Children may.      | Speaker and microphone that work above 17.5 kHz. |

Use the audible Chirp to start. It works on every device, and it makes problems easy to debug because you can hear whether devices play. Move to the near-ultrasonic Chirp when the sound is a nuisance.

The near-ultrasonic Chirp works on most phones from about 2020 on. Some laptop speakers and microphones roll off above about 18 kHz, and then the Chirp is too weak to detect. If Rounds abort with `low-confidence` on a laptop only, try the audible Chirp. Children, and some adults, can still hear near-ultrasonic sound. We have not tested a list of specific devices. If you need to know a model works, try it.

All Peers in a Session use one Chirp. You pick it in `create({ name, chirp })`, and it cannot change afterwards. To switch, create a new Session.

## Calibration and Self-offset

Every device has a distance between its speaker and its microphone: a few centimetres on a phone, up to about 30 cm on a laptop. This is the Self-offset. The formula adds the average of the two devices' Self-offsets to the distance. By default it is 0, so distances read too short by the average of the two devices' speaker-to-microphone distances: typically a few centimetres between phones, more with a laptop.

Two ways to set it:

1. **Know it.** If you know the speaker-to-microphone distance, pass `selfOffsetCm` to `createBeepBeepClient`.
2. **Calibrate.** Put two devices at a known distance, then call `session.calibrate(peerId, knownDistanceCm)`. The SDK runs a Round, works out this device's Self-offset, keeps it for later Rounds and tells the server.

For good calibration:

- Measure the known distance between the speakers and microphones as they face each other, not between the device edges.
- Keep both devices still and in line of sight.
- Pass `{ repeats: 3 }` or more, so that one bad Round does not set a wrong offset.
- Know that `calibrate()` assumes the other device's Self-offset is already right. If it is not, the error lands on this device's value. That keeps this one pair correct, but it can be wrong for other pairs. Calibrate against a device whose Self-offset you know, or calibrate each device against a known reference.

`calibrate()` refuses a result below 0 cm or above 40 cm (`maxSelfOffsetCm`) and throws `CalibrationError`. That means something was off during the measurement. Nothing is stored.

A Self-offset is a property of one device. It cannot fix an error that belongs to one particular pair of devices. Support for that is on the [roadmap](api.md#coming-soon).

## iOS Safari

iOS Safari is best effort. We have not verified accuracy or reliability on real iPhones, so treat the following as things to check, not as guarantees.

- **Silent mode.** By default, iOS can mute Web Audio when the ringer switch is on silent, and it can lower the volume while the microphone is recording. When the browser supports it (Safari 16.4 and later), the SDK sets the audio session type to `play-and-record` to avoid this. If a Chirp is not heard, check the switch and the volume first.
- **Microphone processing.** iOS may apply processing to microphone audio that the page cannot fully turn off. If Rounds abort with `low-confidence` on an iPhone, check `MicSettings` from the engine's `unlock()` result.
- **Gesture and permission.** Call `unlockAudio()` directly inside a tap handler. The page must be served over HTTPS.
- **Sample rate.** Each device reports its own sample rate, and mixed rates are handled, so a different rate on an iPhone is not a problem on its own.

## Placement tips

- **Line of sight.** Keep a clear path between the devices. A hand, a bag or a pocket between them blocks the direct sound, and the detector may pick up a reflection instead, which is longer.
- **Face the speakers.** Point each device's speaker and microphone roughly toward the others. Laying a phone flat on a table with the speaker down muffles the sound.
- **Volume.** Set media volume to about half or higher on every device. A Chirp that is too quiet gives low Confidence.
- **Quiet and still.** Fans, music and voices near the Chirp's band add noise. Do not move devices during a Round.
- **Distance.** Start within 3 m. Farther than that the Chirp gets quieter, and we have no measurements of the SDK beyond about 3 m.
- **Temperature.** Sound is faster in warm air. The default speed is 343 m/s (20 °C). At 30 °C the speed is about 349 m/s, which changes a distance by roughly 2%. Set `speedOfSound` if you know the temperature.
- **Reading Confidence.** Each Pair Distance has a Confidence. Values near 0.9 or above mean the Chirps were found clearly. Hide or flag low values in your UI. Confidence says the Chirp was found. It does not promise that the distance is accurate.

## Continuous measuring and smoothing

The SDK measures one Round per `measure()` call. To follow devices over time, call `measure()` again when the last Round finishes. There is no built-in loop, so you control how often it runs and when it stops. A Round plays sound on every device, so do not run it more often than you need to. Rounds are not instant: expect about N × 500 ms.

Raw distances jump from Round to Round, and sometimes one is far off. For a live display, feed each `round` event to a distance tracker:

```ts
import { createDistanceTracker } from "@beep-beep/sdk";

const tracker = createDistanceTracker({ processNoiseCm: 1 });
```

The tracker keeps a window of recent values per pair, rejects outliers, and filters the rest. If several rejected values agree, it takes them as a real move and jumps there, so a device that was carried across the room is followed within `followRounds` Rounds (default 3). Raise `processNoiseCm` if devices move a lot between Rounds. Pairs with no accepted value for `staleAfterMs` (default 5 s) are reported as stale, so your UI can grey them out. The tracker is tested on simulated data. We have not measured how well it follows people carrying real devices.

If you only need one good number, use `measure({ repeats: 5 })`. It takes the median and rejects pairs whose Rounds disagree.
