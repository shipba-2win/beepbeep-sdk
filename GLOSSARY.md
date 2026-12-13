# BeepBeep SDK

Acoustic ranging between nearby browsers: devices take turns emitting a **Chirp**, each records all of them, and the elapsed times between them give pairwise distances without clock sync.

## Participants

**Session**:
A group of **Peers** and **Observers** that range against each other, identified by a short join code.
_Avoid_: Room, lobby, channel

**Peer**:
A device in a **Session** that emits and records **Chirps** and takes part in **Rounds**.
_Avoid_: Client, node, device, participant

**Observer**:
A **Session** member that receives every session event but never emits or records; used for monitoring.
_Avoid_: Spectator, viewer, admin

**Ready Peer**:
A **Peer** whose audio is unlocked and that has announced its sample rate and **Self-offset**; only Ready Peers are included in a **Round**.

## Ranging

**Round**:
One ranging cycle in which every **Ready Peer** emits one **Chirp** in its **Slot**, every Ready Peer records the whole cycle, and the result is a **Distance Matrix** (or an abort).
_Avoid_: Measurement, ping, cycle, sweep

**Order**:
The sequence of **Peers** assigned to the **Slots** of a **Round**.

**Slot**:
The time window within a **Round** in which exactly one **Peer** (its **Emitter**) plays its **Chirp**.
_Avoid_: Turn, tick

**Emitter**:
The **Peer** that played a given **Chirp**.
_Avoid_: Sender, source, speaker

**Chirp**:
The frequency-sweep sound a **Peer** plays in its **Slot**, shaped by the **Session**'s **Chirp Spec**.
_Avoid_: Beep, ping, tone, signal

**Chirp Spec**:
The band, duration, and fade of the **Chirp**; one per **Session**, shared by all its **Peers**.

**Detection**:
The position (in samples of the recording **Peer**'s own recording) at which a given **Emitter**'s **Chirp** was found, with its **Confidence**.
_Avoid_: Peak, hit, arrival

**Confidence**:
How clearly a **Detection** stands out from the noise around it, from 0 (what noise alone produces) to 1 (a clear **Chirp**); low Confidence aborts the **Round**. See ADR 0008.

**Report**:
The set of **Detections** one **Peer** produced for a **Round**, together with that Peer's sample rate.

**Interval**:
The time a **Peer** measures in its own recording between two **Detections**; the BeepBeep distance comes from the difference of two Peers' Intervals.
_Avoid_: Delta, gap, TDoA

**Self-offset**:
The distance between a **Peer**'s own speaker and microphone, added as a correction to every distance involving that Peer.
_Avoid_: K, bias, calibration constant

**Calibration**:
Deriving a **Peer**'s **Self-offset** from one **Round** at a known distance.

**Pair Distance**:
The estimated distance between two **Peers** from one **Round**, with its **Confidence**.

**Distance Matrix**:
All **Pair Distances** of a **Round**.

**Layout**:
Relative 2D positions of a **Round**'s **Peers**, derived from its **Distance Matrix**, in a frame fixed by the **Order** (first Peer at the origin, second on the +x axis, first Peer off that axis at y > 0). Only exists for 3 or more Peers.
_Avoid_: Map, coordinates, location
