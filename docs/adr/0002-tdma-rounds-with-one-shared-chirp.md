# TDMA Rounds with one shared Chirp per Session

A Round gives each Ready Peer one Slot (~500 ms) in a server-assigned Order; all Peers record the whole Round and the k-th Detection is attributed to the k-th Emitter in the Order. One Round of N Chirps yields all N·(N−1)/2 Pair Distances. Every Peer uses the Session's single Chirp Spec, so Emitters are told apart by time, not by waveform. Slot timing only needs to keep Chirps apart; precision comes from sample counting within each recording, so WebSocket jitter does not affect accuracy.

## Consequences

- A Round takes roughly N × 500 ms plus tail, so it is slow for large N; fine for a room-scale Session.
- A missed or spurious Detection breaks the Order mapping, so the Round aborts rather than guessing. Per-Peer distinct Chirps would remove this and are a possible later change.
- Changing the Chirp Spec means creating a new Session.
