---

title: Protocol
description: The wire protocol between clients and servers, for people writing their own server or client.
order: 6
---

# Protocol

The browser SDK and a BeepBeep server talk JSON over one WebSocket. This page is an overview for people who write a server or another client. The schemas in `@beep-beep/protocol` are the source of truth: every message is defined once as a zod schema, and both sides should import them instead of copying the shapes.

The server is [`shipba-2win/beepbeep-server`](https://github.com/shipba-2win/beepbeep-server), which is a separate repository. It builds on `@beep-beep/protocol` and `@beep-beep/dsp`. The server computes distances and the Layout using `@beep-beep/dsp`. Clients only detect Chirps and send Reports.

## Basics

- Endpoint: `WS /ws`. The server also offers `GET /health`, which returns `{ status, uptimeS, sessions, peers, protocolVersion }`. `ENDPOINTS` in the package holds both paths.
- Every message is a JSON object with a `type` field. `ClientMessage` and `ServerMessage` are discriminated unions on `type`.
- The first client message on a connection is `hello` with the protocol version `v`. `PROTOCOL_VERSION` is currently `1`. A breaking change bumps it.
- Helpers: `parseClientMessage(raw)`, `parseServerMessage(raw)` and `encodeMessage(message)`. The parsers accept a JSON string or an already parsed value and return `{ ok: true, message }` or `{ ok: false, error }`.

```ts
import { parseClientMessage } from "@beep-beep/protocol";

function onSocketMessage(raw: string): void {
  const parsed = parseClientMessage(raw);
  if (!parsed.ok) {
    console.warn(parsed.error);
    return;
  }
  console.log(parsed.message.type);
}
```

## Client to server

| `type`           | Fields                                  | Meaning                                                              |
| ---------------- | --------------------------------------- | -------------------------------------------------------------------- |
| `hello`          | `v`, `resumeToken?`                     | First message. Include `resumeToken` to resume a seat after a drop.  |
| `session.create` | `name`, `chirp?`                        | Create a Session. The server uses its default Chirp Spec if omitted. |
| `session.join`   | `code`, `name`, `role` (default `peer`) | Join a Session as a `peer` or an `observer`.                         |
| `peer.ready`     | `sampleRate`, `selfOffsetCm`            | Audio is unlocked. May be sent again to update the values.           |
| `round.request`  |                                         | Ask the server to run a Round now.                                   |
| `round.armed`    | `roundId`                               | This Peer has started recording.                                     |
| `round.report`   | `roundId`, `sampleRate`, `detections[]` | This Peer's Detections, in samples of its own recording.             |
| `session.leave`  |                                         | Leave the Session.                                                   |
| `ping`           | `t?`                                    | Keep-alive. The server answers with `pong`.                          |

A `Detection` is `{ emitterId, sampleIndex, confidence }`. `sampleIndex` may be fractional.

## Server to client

| `type`          | Fields                             | Meaning                                                                                            |
| --------------- | ---------------------------------- | -------------------------------------------------------------------------------------------------- |
| `welcome`       | `peerId`, `resumeToken`, `resumed` | Reply to `hello`. `resumed` is true when a seat was restored.                                      |
| `session.state` | `state`                            | Snapshot of the Session: `code`, `chirp`, `peers[]` and the running `round`. Sent on every change. |
| `round.start`   | `roundId`, `order[]`, `slotMs`     | Start recording now. The Round emits in `order`, one Slot of `slotMs` each.                        |
| `round.emit`    | `roundId`                          | Sent only to the Emitter of the current Slot: play your Chirp now.                                 |
| `round.stop`    | `roundId`                          | Stop recording, detect Chirps, send `round.report`.                                                |
| `round.result`  | `result`                           | The `RoundResult`: `roundId`, `order`, `distances`, `layout`, `reports`, `completedAt`.            |
| `round.aborted` | `roundId`, `reason`, `peerId`      | The Round failed. `reason` is an `AbortReason`.                                                    |
| `error`         | `code`, `message`, `inReplyTo?`    | A request failed. `code` is an `ErrorCode`.                                                        |
| `pong`          | `t?`                               | Reply to `ping`.                                                                                   |

Observers receive every server message, and must not send `round.*` messages. The server answers with `error` code `forbidden`.

## Round flow

```text
client                         server                        other peers
  | -- round.request ----------> |
  |                              | -- round.start (order, slotMs) --> all Ready Peers
  | <-- round.start ------------ |
  | -- round.armed ------------> |  <---------- round.armed ----------
  |                              |   (all armed)
  |                              | -- round.emit --> Peer 1 (Slot 1)
  |                              | -- round.emit --> Peer 2 (Slot 2, slotMs later)
  |                              |   ... one per Peer ...
  | <-- round.stop ------------- |
  | -- round.report -----------> |  <---------- round.report --------
  |                              |   (all reported: compute distances)
  | <-- round.result ----------- |  --> all members, Observers included
```

In words:

1. A Peer sends `round.request`. The server needs at least 2 Ready Peers and no Round already running. Otherwise it answers `error` with `not-enough-peers` or `busy`.
2. The server sends `round.start` to every Ready Peer with the Order and the Slot length. Each Peer starts recording and answers `round.armed`.
3. When every Peer is armed, the server sends `round.emit` to each Peer in turn, one per Slot.
4. After the last Slot, the server sends `round.stop`. Each Peer finds the Chirps in its recording and sends `round.report` with one Detection per Emitter.
5. The server computes the Distance Matrix and the Layout, and sends `round.result` to every member. If anything fails, it sends `round.aborted` instead.

The Round state machine and its timeouts and thresholds (Slot length, how long to wait for `round.armed` and `round.report`, the Confidence threshold) belong to the server. A client must not depend on their exact values. Slot timing only keeps Chirps apart. Accuracy comes from sample counting inside each recording.

### Abort reasons

`low-confidence`, `detection-count`, `arming-timeout`, `collecting-timeout` and `peer-dropped`. See the [API reference](api.md#roundabortederror) for their meaning.

### Reconnect and resume

On `welcome`, the client stores `resumeToken`. After a drop it opens a new connection and sends `hello` with that token. If the server still holds the seat, `welcome` has `resumed: true`, and the Peer id and Session are unchanged. Otherwise the server answers `error` with `resume-failed`. How long a seat is held is the server's choice.

## Writing a client

A client that is not the SDK has to do the Peer's part of a Round: record the microphone from `round.start` to `round.stop`, play the Chirp when told, find each Emitter's Chirp, and report positions in samples of its own recording at its own sample rate. `@beep-beep/dsp` provides `generateChirp` and `detectChirps` for that. Record with echo cancellation, noise suppression and auto gain off, and check the recording for dropped samples, or the sample counts will be wrong.

## Writing a server

A server holds Sessions and Round state, enforces one Round at a time, and builds the Distance Matrix from the Reports with `computeDistanceMatrix` from `@beep-beep/dsp`, and the Layout with `layout`. It applies each Peer's `selfOffsetCm` from `peer.ready`. Message validation comes from `ClientMessage`. For a working example, read the [server repository](https://github.com/shipba-2win/beepbeep-server).
