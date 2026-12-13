# Playground (dev only)

Unstyled page for testing the real Web Audio engine on real devices. It is not part of any published package and is never imported by one. It connects to whatever server URL you give it, such as the dev server of the server repo ([ADR 0006](../docs/adr/0006-server-lives-in-a-separate-repo.md)).

## Run it

```sh
bun install
bun run playground
```

This serves the page over HTTPS on `0.0.0.0:8443` and prints the URLs, for example:

```
Playground: https://localhost:8443
On your network: https://192.168.1.20:8443
```

Set `PORT` to change the port. Browsers only allow microphone access on HTTPS (or `localhost`), so a phone needs the HTTPS URL.

### Certificate

On first start the script runs `openssl` to create a self-signed certificate in `playground/certs/` (gitignored, never commit it). It lists `localhost`, `127.0.0.1` and your current LAN IPs as names. If your LAN IP changes, delete `playground/certs/` and restart.

A browser will warn about a self-signed certificate. On the phone, tap Advanced, then Proceed. For a trusted certificate without the warning, use [mkcert](https://github.com/FiloSottile/mkcert):

```sh
mkcert -install
mkdir -p playground/certs
mkcert -cert-file playground/certs/dev.crt -key-file playground/certs/dev.key localhost 127.0.0.1 192.168.1.20
```

(mkcert's root CA must also be installed on the phone for the warning to go away.) To use certificate files elsewhere, set `TLS_CERT` and `TLS_KEY`.

## Test with a laptop and an Android phone

1. Start the dev server from the server repo on the laptop. Only the laptop connects to it (through the playground's relay), so it can listen on localhost.
2. Connect the laptop and the phone to the same Wi-Fi.
3. On the laptop run `SERVER_URL=ws://127.0.0.1:<dev server port>/ws bun run playground`. Open `https://localhost:8443` in desktop Chrome.
4. On the phone open the "On your network" URL in Chrome and accept the certificate warning.
5. In both pages keep the default server URL, `wss://<page host>/ws` (see below).
6. On the laptop: enter a name, press Create, then Unlock audio and allow the microphone. Read the code from the Peers output or the code field.
7. On the phone: enter a name and the code, press Join, then Unlock audio and allow the microphone.
8. Press Measure on either device. The `round` event shows the Distance Matrix as JSON.

Unlock audio must be pressed on each device, from a tap, before Measure. A device only becomes a Ready Peer after that.

### Server URL and the mixed-content caveat

The page is served over HTTPS, and browsers block insecure `ws://` connections from an HTTPS page (mixed content); Firefox reports this only as "can't establish a connection". So the playground server relays WebSockets: the page connects to `wss://<page host>/ws` (the default URL) and the playground forwards each connection to the server repo's dev server over plain `ws://`. Tell it where that server is with `SERVER_URL` (default `ws://127.0.0.1:3000/ws`):

```sh
SERVER_URL=ws://127.0.0.1:8445/ws bun run playground
```

Both devices use the default URL, and only the laptop needs to reach the dev server. You can still type another URL in the page, such as a `wss://` server with its own certificate. The URL is saved in the browser's local storage: if you used the page before, clear the field's saved value by setting it back to `wss://<page host>/ws`.

## The automatic room

The playground server keeps a "current room": the Session code and the Chirp every open page should use. The first page you open creates the Session and publishes its code; every other page joins it with its own name, with no code to type. If the Session is gone (server restarted, everyone left), the next page recreates it. Tick "follow the room" off (or press Leave) to stay out of it; Create and Join keep working by hand, and a Session made with Create becomes the room's.

The room lives in memory in `serve.ts`: `GET /dev/room` (state), `POST /dev/room` (`claim`, `publish`, `switch`, `gone`, `release`) and `GET /dev/room/events` (Server-Sent Events). It is dev-only; nothing here changes the wire protocol.

**Switching the Chirp.** A Chirp is fixed per Session ([ADR 0002](../docs/adr/0002-tdma-rounds-with-one-shared-chirp.md)), so the Settings panel's "Apply to room" makes the page that pressed it create a new Session with the new Chirp. Every page leaves the old Session, joins the new one and announces itself Ready again (the audio stays unlocked). Presets are audible 2-6 kHz / 50 ms and near-ultrasonic 17.5-20.5 kHz / 100 ms; custom values are checked with the protocol's `ChirpSpec`.

**Settings** (collapsible, saved in the browser). Per device: Rounds per measurement, consistency tolerance and max range, max Self-offset, Self-offset, tracker settings and detection settings (`detection` in the client options; blank means the SDK default). A change is logged with the effective values. Self-offset and detection live in the client, so changing them rejoins the room with a fresh client; Calibrate fills in the solved Self-offset. The offset is kept per device in the browser: a Chirp switch, a recreated Session and a reload all announce it again in the new Session. "Reset offset" in the panel sets it back to 0 cm.

### End-to-end check

`playground/e2e/room.ts` drives three headless Chrome pages with Playwright (not a dependency of this repo; it is not run in CI). Start the playground against a BeepBeep server, then:

```sh
PORT=9443 SERVER_URL=ws://127.0.0.1:8445/ws bun playground/serve.ts
BASE=https://127.0.0.1:9443/ PLAYWRIGHT=/path/to/node_modules/playwright-core bun playground/e2e/room.ts
```

## Diagnosing failed Rounds

After every Round each device logs a `heard` event: recording length, peak and RMS level (dBFS), and where the strongest Chirps were found with their Confidence. The server aborts a Round with `low-confidence` when any Detection is below its threshold (0.5 by default), so `heard` shows which device and which Chirp was too weak. Two Chirps of about 0.9 is a clean Round; values near 0.02 mean the device heard no Chirp at all.

Each recording is also uploaded to the playground server and saved as `playground/recordings/<time>-<name>.wav` with a `.json` next to it (gitignored). Replay them through the SDK's detection offline:

```sh
bun --conditions=beepbeep-source playground/replay.ts            # the 10 newest
bun --conditions=beepbeep-source playground/replay.ts some.wav   # specific files
```

"Download last recording" saves the same WAV from the page.

## Manual test notes

Setup: quiet room, laptop and phone speakers and microphones facing each other, placed 1 m apart (measured speaker to microphone as best you can), phone volume at about 70%.

Acceptance criteria of [#8](https://github.com/shipba-2win/beepbeep-sdk/issues/8):

- [ ] Desktop Chrome laptop and Android Chrome phone measure a 1 m distance within ±5 cm after calibration, in a quiet room.
  - Place the devices 1 m apart, press Calibrate on each device with the other as the peer and 100 cm, then Measure at 1 m. Repeat at 0.5 m and 2 m and note the results.
- [ ] Works when the two devices have different sample rates.
  - Compare `sampleRate` in the Peers output. Typically 48000 on the laptop and 44100 or 48000 on the phone. Note the actual values.
- [ ] The playground is not part of any published package. (`playground/` is outside `packages/`; check it stays out of every `files` and `exports`.)
- [ ] Notes on iOS Safari (below).

Also check:

- [ ] Peers list updates when a device joins, becomes ready or leaves.
- [ ] `aborted` shows a reason when a device is muted or leaves mid-Round.
- [ ] Both devices receive the `round` event, whoever pressed Measure.
- [ ] Repeat 10 Measures at 1 m and record the spread.

Results:

| Date | Devices | Sample rates | Distance | Measured | Notes |
| ---- | ------- | ------------ | -------- | -------- | ----- |
|      |         |              |          |          |       |

### iOS Safari notes

_To fill in: iOS and Safari version, whether the microphone prompt and Unlock audio worked, whether AudioWorklet loaded, sample rate, whether the Chirp was heard and detected, what failed._

## Test at known distance and analysis

Put two devices at a measured distance, join both to a Session, unlock audio on both (the log
shows the mic settings the browser applied; echo cancellation, noise suppression and auto gain
should be `false`). On both devices tick "save ground truth" and type the same true distance in
cm. Press "Run" on one device: it runs N Rounds, and each device uploads one record per Round
to `playground/recordings/runs/<session>/` (`<roundId>-<name>.json` plus the recording `.wav`):
Report, result or abort reason, true distance, Chirp, user agent and mic settings. Needs exactly
two ready devices. Repeat at other distances and with other device pairs (a pair needs at least
three devices overall for the calibration below).

```sh
bun run analyze [dir]     # default: playground/recordings
```

Prints, per device pair and distance: success rate, abort reasons, bias (median error), spread
(std, IQR) and the slope of the error against distance. Then, per recording, whether the chosen
peak looks like the direct sound or a later reflection (an earlier peak within 20 ms at 50 % or
more of the chosen one), the devices whose mic processing is still on, and a least-squares
Self-offset per device with the residual bias per pair. A residual near 0 means one offset per
device is enough; a clear residual on a pair points at a per-pair correction.
