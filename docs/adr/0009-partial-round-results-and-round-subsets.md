# Partial Round results and Round subsets

A Round no longer aborts because one pair of Peers can't hear each other. Two additive protocol changes (no `PROTOCOL_VERSION` bump):

- `round.request.peers` limits a Round to a subset of the Session's Ready Peers (at least 2 distinct; the requester need not be in it). The Order, Slots, `round.start` and `round.result.order` cover only those Peers. Absent means every Ready Peer, as before. A bad subset is answered with the existing `not-enough-peers` (fewer than 2 distinct Peers, or a listed Peer isn't Ready) or `peer-not-found` (a listed id isn't a Peer of the Session).
- `round.result.dropped` lists pairs the server left out of `distances`, each with a reason (`low-confidence`, `missing-detection`, `inconsistent`). A pair is dropped when either Peer's Detection of the other's Chirp, or either Peer's Detection of its own Chirp, is below the Confidence threshold or missing. The Round aborts (`low-confidence` or `detection-count`) only when no pair remains. `layout` is solved from the remaining pairs for the Peers they connect, and is null when fewer than 3 Peers are.

Real-device tests showed why. A MacBook that can't pick up phones' near-ultrasonic Chirps aborted every Round, including a calibration between two phones in the same Session. Under ADR 0002 a Round gives all pairs or nothing; this keeps the one-Chirp-per-Peer Round and the time-ordered attribution, and only changes what the server does with weak Detections.

The SDK uses both. `calibrate()` always runs its Rounds with `peers: [self, other]`. `measure({ peers })` passes the subset through, with `repeats` too. `combineDistances`, `findInconsistentPairs` and the distance tracker already skip pairs that are absent, so partial Rounds feed them unchanged; a repeated measurement reports in `dropped` the pairs no Round measured.

## Pair Bias

Calibration only solved a Self-offset, a physical speaker-to-mic distance that is never negative, while measured pairs showed a constant 5-10 cm error that sometimes needs a negative correction. `calibrate(peer, cm, { mode: "pair-bias" })` instead learns the signed correction for that one pair (known minus measured), and the client adds it to every Pair Distance of the pair in `round` events and `measure()` results, before consistency checks and the tracker. The client option `pairBiasCm` sets it up front and `session.pairBiasCm()` reads it. The table is keyed by the two Peer ids sorted and joined with `|`.

## Consequences

- Pair Bias lives in the client only. The server, observers and other devices see uncorrected distances unless they use the same table. Peer ids change between Sessions, so a table only fits the Peers it was learned for.
- A Round can succeed with fewer pairs than expected, so callers read `dropped` instead of assuming one distance per pair.
- The server repo must implement both messages' behaviour; old clients ignore `dropped`, and old servers ignore `peers` and keep running all-Peer Rounds (a client can't tell, so `calibrate()` against an old server works as it did, but without protection from other devices).
- Attribution still pairs the k-th Detection with the k-th Emitter. A Peer that misses one Chirp can shift its later Detections onto the wrong Emitters. The server rule needs all four Detections of a pair to be strong, and a shifted attribution usually leaves one of them weak, but it is not a guarantee. Per-Peer distinct Chirps (ADR 0002) would remove it.
