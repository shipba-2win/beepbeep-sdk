import type { PairDistance, PeerId, RoundResult } from "@beep-beep/protocol";
import { layoutOf } from "./repeat";

/**
 * Signed correction in cm per pair, keyed by {@link pairBiasKey}. Added to the Pair Distance of
 * that pair. Client-side only: the server and other devices never see it.
 */
export type PairBiasTable = Record<string, number>;

/** Key of a pair in a {@link PairBiasTable}: the two Peer ids sorted and joined with `|`. */
export function pairBiasKey(a: PeerId, b: PeerId): string {
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

/** Add each pair's bias to its distance. Other fields stay as they are. */
export function applyBiasToDistances(
  distances: readonly PairDistance[],
  bias: Readonly<PairBiasTable>,
): PairDistance[] {
  return distances.map((d) => {
    const b = bias[pairBiasKey(d.a, d.b)];
    return b === undefined ? d : { ...d, cm: d.cm + b };
  });
}

/**
 * Correct a Round's Pair Distances with the client's pair bias. When any distance changes, the
 * Layout is solved again from the corrected distances so both stay consistent; otherwise the
 * result is returned as it is.
 */
export function applyPairBias(result: RoundResult, bias: Readonly<PairBiasTable>): RoundResult {
  if (!result.distances.some((d) => bias[pairBiasKey(d.a, d.b)] !== undefined)) return result;
  const distances = applyBiasToDistances(result.distances, bias);
  return { ...result, distances, layout: layoutOf(result.order, distances) };
}
