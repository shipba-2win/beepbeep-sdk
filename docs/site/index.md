---

title: BeepBeep SDK
description: Centimetre-level distances between nearby phones and laptops, measured from a plain browser.
order: 1
---

# BeepBeep SDK

BeepBeep SDK measures the distance between nearby phones and laptops using sound. Devices take turns playing a short **Chirp**, and every device records all of them. From the recordings, the SDK works out how far apart the devices are, to within a few centimetres in good conditions. It runs in a normal browser with Web Audio. There is no app to install and no clock synchronization between devices.

The method is BeepBeep two-way ranging ([Peng et al., SenSys 2007](how-it-works.md#reference)). Each device only counts audio samples in its own recording, so it never needs to agree on the time with another device. The delay inside each device's speaker and microphone cancels out as well. [How it works](how-it-works.md) explains why.

## Who it is for

Web developers who want to build proximity features: multi-device games, "who is next to me" screens, room-scale demos, or a live map of the devices in a room. If you can build a web page, you can use it. You start against a mock client, with no second device and no server, and switch to the real client later by changing one line ([Quickstart](quickstart.md)).

## What is in the box

| Package               | What it is                                                                                                          |
| --------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `@beep-beep/sdk`      | The browser client and a mock client. This is the one most developers use.                                          |
| `@beep-beep/protocol` | The wire contract: zod schemas and types for every message, plus example fixtures. Used by clients and servers.     |
| `@beep-beep/dsp`      | The pure math: Chirp generation, matched-filter detection, distances and Layout. Runs in Node, Bun and the browser. |

All three are ESM packages with type declarations, published on npm under the `@beep-beep` scope. They share one version and release together.

## You need a server

The browser client does not talk to other devices directly. It connects to a BeepBeep server over a WebSocket. The server keeps the Sessions, tells devices when to play, and turns their reports into distances. The server lives in a separate repository, [`shipba-2win/beepbeep-server`](https://github.com/shipba-2win/beepbeep-server), and is built on `@beep-beep/protocol` and `@beep-beep/dsp`. You can also write your own server from the [protocol overview](protocol.md).

## Where to go next

- [Quickstart](quickstart.md): install and measure your first distance.
- [How it works](how-it-works.md): the idea behind two-way ranging.
- [API reference](api.md): every public option, method and event.
- [Accuracy and devices](accuracy-and-devices.md): what to expect, and how to get good results.
- [Protocol](protocol.md): the messages, for people writing a server or another client.
- [FAQ](faq.md): short answers to common questions.
