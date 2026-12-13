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
One ranging cycle in which every **Ready Peer** (or every Peer of the requested **Round Subset**) emits one **Chirp** in its **Slot**, all of them record the whole cycle, and the result is a **Distance Matrix** (or an abort).
_Avoid_: Measurement, ping, cycle, sweep

**Round Subset**:
The Peers a **Round** is limited to, named in `round.request.peers`: at least 2 distinct Ready Peers of the **Session**, and the requester need not be one of them. Without it every Ready Peer takes part. The other Peers neither emit nor record, so one that can't hear the rest can't break a Round it isn't in. See ADR 0009.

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
How clearly a **Detection** stands out from the noise around it, from 0 (what noise alone produces) to 1 (a clear **Chirp**); low Confidence drops the **Pair Distances** that need it, and aborts the **Round** only when none is left. See ADR 0008 and 0009.

**Report**:
The set of **Detections** one **Peer** produced for a **Round**, together with that Peer's sample rate.

**Interval**:
The time a **Peer** measures in its own recording between two **Detections**; the BeepBeep distance comes from the difference of two Peers' Intervals.
_Avoid_: Delta, gap, TDoA

**Self-offset**:
The distance between a **Peer**'s own speaker and microphone, added as a correction to every distance involving that Peer.
_Avoid_: K, calibration constant

**Calibration**:
Deriving a **Peer**'s **Self-offset** from one **Round** at a known distance.

**Pair Bias**:
A signed correction in cm, kept by one client for one pair of Peers and added to that pair's **Pair Distance** (known distance minus measured distance, so it may be negative, unlike a **Self-offset**). Applied only by the client that holds it: the server and other devices see uncorrected values. Learned by `calibrate(..., { mode: "pair-bias" })`.

**Pair Distance**:
The estimated distance between two **Peers** from one **Round**, with its **Confidence**.

**Distance Matrix**:
All **Pair Distances** of a **Round** that the server could measure; the others are **Dropped Pairs**.

**Dropped Pair**:
A pair the server left out of a **Round**'s Distance Matrix, listed in `round.result.dropped` with a reason (`low-confidence`, `missing-detection`, `inconsistent`). A pair is dropped when either Peer's **Detection** of the other's **Chirp**, or either Peer's Detection of its own Chirp, is below the Confidence threshold or missing. A Round aborts only if no pair remains.

**Layout**:
Relative 2D positions of the **Peers** that appear in at least one pair of a **Round**'s **Distance Matrix**, derived from it, in a frame fixed by the **Order** (first Peer at the origin, second on the +x axis, first Peer off that axis at y > 0). Only exists when 3 or more Peers are connected by remaining pairs.
_Avoid_: Map, coordinates, location
