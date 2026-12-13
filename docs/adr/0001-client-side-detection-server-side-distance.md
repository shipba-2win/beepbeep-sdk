# Detect chirps on the client, compute distances on the server

Each Peer runs chirp detection on its own recording and sends only a Report (sample indices, confidence, sample rate) over the WebSocket; the server turns the Reports of a Round into the Distance Matrix using the pure math in `@beep-beep/dsp`. This keeps messages tiny and keeps audio on the device, as in the original BeepBeep design, while giving one source of truth that Observers can watch.

## Considered Options

- **Upload raw PCM and detect on the server**: rejected; ~100 KB+ per Peer per Round over flaky mobile links, and audio leaves the device.
- **Every client computes the matrix**: rejected; N copies of the same computation can disagree, and Observers would have to duplicate it.
