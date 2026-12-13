import {
  createDistanceTracker,
  type DistanceTrackerOptions,
  type PairTrack,
  type RoundResult,
} from "@beep-beep/sdk";

/** Live distances: the tracker's smoothed value next to the latest raw one, per pair. */
export function createTrackerView(
  table: HTMLElement,
  names: () => ReadonlyMap<string, string>,
  options: DistanceTrackerOptions = { staleAfterMs: 15_000 },
) {
  let tracker = createDistanceTracker(options);
  const render = (): void => {
    const label = (id: string) => names().get(id) ?? id;
    const rows = tracker
      .pairs()
      .map(
        (t: PairTrack) =>
          `${label(t.a)} - ${label(t.b)}: ${t.smoothedCm.toFixed(1)} cm smoothed, ` +
          `${t.lastRawCm.toFixed(1)} raw, ±${t.spreadCm.toFixed(1)} spread, ` +
          `${t.samples} samples (${t.rejected} rejected), ${(t.ageMs / 1000).toFixed(1)}s ago` +
          (t.stale ? " STALE" : ""),
      );
    table.textContent = rows.length ? rows.join("\n") : "(no rounds yet)";
  };
  setInterval(() => {
    tracker.sweep();
    render();
  }, 500);
  return {
    add(round: RoundResult): void {
      tracker.update(round);
      render();
    },
    /** Use new tracker settings. The tracker starts over: its history was filtered with the old ones. */
    configure(next: DistanceTrackerOptions): void {
      tracker = createDistanceTracker(next);
      render();
    },
    reset(): void {
      tracker.reset();
      render();
    },
  };
}
