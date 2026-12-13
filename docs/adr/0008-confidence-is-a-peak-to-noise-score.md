# Confidence is a peak-to-noise score

A Detection's Confidence says how far its matched-filter peak stands above the correlation's local noise floor (the median over the two Chirp lengths before the peak, a CFAR detector; after the peak the correlation holds the Chirp's own reverb, so it is left out), mapped to [0, 1]: 0 for peaks noise alone produces, about 0.5 at 5.7 times the floor, above 0.9 for a clear Chirp. It replaces the normalised correlation (peak divided by the recording's energy under the Chirp), which real rooms pushed to 0.2–0.4 even for clearly audible Chirps: the Chirp's own echoes and out-of-band sound like voices and fans count against it. Detection also ranks candidates by that score instead of loudness, takes the earliest strong peak as the direct sound, and keeps hits half a Slot apart, so the reverb tail of a Peer's own loud Chirp can't pass for the next one.

## Consequences

- The server keeps its threshold (0.5 by default) with the same meaning, "this is a real Chirp", and nothing changes on the wire. Simulated rooms (`packages/dsp/bench/`) go from 0–60% of Rounds passing to 100%, while a missing Chirp stays at or below about 0.25.
- Confidence no longer measures how much noise is mixed into the Chirp, only whether it was found; two clean Detections both read close to 1.
- The near-ultrasonic preset becomes practical: `NEAR_ULTRASONIC_CHIRP_SPEC` is now 17.5–20.5 kHz over 100 ms with 10 ms fades, inaudible to most adults. The 2–6 kHz default stays as the fallback for hardware that rolls off above ~18 kHz.
