# Server computes the Layout in a frame fixed by the Order

Every `round.result` with 3 or more Peers carries a Layout: one Position (x, y in cm) per Peer. The server computes it from the Distance Matrix by calling the pure solver in `@beep-beep/dsp` (classical MDS, refined by Confidence-weighted least squares), the same way it computes distances (ADR 0001). Distances alone can't fix rotation, translation or mirroring, so the frame is a convention: `order[0]` at (0, 0), `order[1]` on the +x axis, and the first Peer off that axis at y > 0. With 2 Peers `layout` is null.

## Considered Options

- **Each client computes positions from `distances`**: rejected for the same reason as ADR 0001; clients and Observers could draw different maps from the same Round.
- **Always include a Layout, even for 2 Peers**: rejected; two points on the x axis tell a UI nothing beyond the one Pair Distance.

## Consequences

- The frame moves when the Order changes (e.g. a Peer joins), so UIs that animate between Rounds must align Layouts themselves (e.g. Procrustes on shared Peers).
- 3D Layouts and an absolute orientation (compass, a fixed anchor Peer) are out of scope.
