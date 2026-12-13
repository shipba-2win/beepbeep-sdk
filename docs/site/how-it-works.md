---

title: How it works
description: BeepBeep two-way ranging explained without the math, then with it.
order: 2
---

# How it works

## The idea

You can measure distance with sound if you know how long it took to travel. The hard part is knowing that time. If device A plays a sound and device B listens, B would need a clock that matches A's to within a fraction of a millisecond. Sound covers 1 cm in about 29 microseconds, so even tiny clock errors ruin the result. Delays inside the phone (audio buffers, the speaker, the microphone) add more error.

BeepBeep avoids both problems. Two devices, A and B, do this:

1. A and B both start recording.
2. A plays a Chirp. B plays its own Chirp a moment later.
3. Each device finds both Chirps in its own recording and counts the samples between them.
4. The two counts are combined to get the distance.

Neither device needs to know when the other one played. It only needs to know where, in its own recording, the two Chirps are.

## Timeline

```text
Time passes to the right. Each row is one device's own recording.

Device A  |--[A plays]------------------------[B arrives]-------|
               ^ A hears itself                 ^ A hears B
               |<--------- Interval A -------->|

Device B  |-----------[A arrives]--[B plays]--------------------|
                        ^ B hears A  ^ B hears itself
                        |<-- Interval B -->|
```

A hears its own Chirp almost at once, because its speaker is next to its microphone. A hears B's Chirp later, after it has crossed the room. B hears A's Chirp after the sound has crossed the room, and then its own.

Compare the two intervals. Interval A is the gap between the two Chirps as A heard them. Interval B is the gap as B heard them. The distance travelled by sound appears in both, with opposite signs:

- A's gap is **longer** than the time between the two plays by one trip.
- B's gap is **shorter** than the time between the two plays by one trip.

The difference between the two gaps is therefore two trips, and nothing else.

## Why clocks and speaker latency cancel

Both devices record from before the first Chirp until after the second. Each one measures the time between the two Chirps using only its own sample counter, so the two devices' clocks never get compared. Any fixed delay in a device's audio path (output buffer, input buffer) shifts the arrival of that device's own Chirp and the other one's by the same amount in its recording. Because only the gap between them is used, the shift drops out. When you subtract Interval B from Interval A, the moment each device chose to play drops out too.

What does not cancel is the physical distance between a device's speaker and its microphone. That is the Self-offset, and it is handled as a correction. See [Accuracy and devices](accuracy-and-devices.md#calibration-and-self-offset).

## The formula

```text
D = c / 2 * (Interval_A - Interval_B) + (offset_A + offset_B) / 2
```

In plain words:

- `Interval_A` and `Interval_B` are the two gaps, in seconds. Each is a count of samples divided by that device's own sample rate. This is why two devices with different sample rates (44.1 kHz and 48 kHz, for example) still agree.
- `c` is the speed of sound. The default is 343 m/s, which is about 20 °C. You can change it with the `speedOfSound` client option.
- The difference of the gaps is two trips, so `c / 2` times it gives one trip, which is the distance.
- `offset_A` and `offset_B` are the Self-offsets: the distance between each device's own speaker and microphone. Half of their sum is added back as a correction.

## Rounds with more than two devices

The SDK does not run one measurement per pair. A **Round** gives every Ready Peer one **Slot**, in an order the server picks. Each Peer plays one Chirp in its Slot, and every Peer records the whole Round. With N Peers there are N Chirps, and each Peer reports where it found each Chirp. From one Round the server computes all N·(N−1)/2 Pair Distances. That set is the **Distance Matrix**. With 3 or more Peers the server also computes a **Layout**, which is a relative 2D map of the Peers.

Slots only need to keep the Chirps apart in time. WebSocket delay does not affect accuracy, because precision comes from counting samples inside each recording. All Peers in a Session play the same Chirp. The k-th Detection in a recording is taken to belong to the k-th Peer in the Order. Because of that, a missed or extra Detection aborts the Round instead of producing a guess.

## Finding the Chirp

A **Chirp** is a short sound whose pitch sweeps from one frequency to another, for example 2 kHz up to 6 kHz in 50 ms. The sweep shape makes it easy to find in a recording, even with noise.

**Matched filter.** The recording is compared against the known Chirp at every position (a cross-correlation). The result peaks where the Chirp is in the recording. The SDK refines the peak to a fraction of a sample, so the position is not limited to whole samples.

**First arrival.** In a room, sound also bounces off walls and tables, and a reflection can be stronger than the direct sound. The reflection always arrives later. The detector takes the earliest strong peak as the direct sound, and ignores peaks within half a Slot of a hit so that the echo tail of a loud Chirp is not mistaken for the next Chirp.

**Confidence.** Each **Detection** has a Confidence from 0 to 1. It measures how far the peak stands above the typical noise level around it. Noise alone gives about 0. A clear Chirp gives above 0.9. A Detection below the server's threshold (the server decides it; 0.5 is a common default) aborts the Round, so the system fails instead of returning a wrong distance. Confidence says whether the Chirp was found. It does not say how accurate the distance is.

Each Peer sends only a **Report**: the sample positions of its Detections, their Confidence, and its sample rate. The audio stays on the device. The server turns the Reports into distances using `@beep-beep/dsp`.

## Reference

Chunyi Peng, Guobin Shen, Yongguang Zhang, Yanlin Li and Kun Tan. [BeepBeep: A High Accuracy Acoustic Ranging System using COTS Mobile Devices](https://doi.org/10.1145/1322263.1322265). Proceedings of the 5th ACM Conference on Embedded Networked Sensor Systems (SenSys), 2007.

BeepBeep SDK follows the paper's three ideas: two-way sensing, self-recording and sample counting. It is a new implementation for the browser, and the paper's results were measured with native code, not with this SDK. See [Accuracy and devices](accuracy-and-devices.md).
