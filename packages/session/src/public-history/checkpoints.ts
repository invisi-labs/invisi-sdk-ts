import type { CanonicalBlock } from "@invisi-labs/protocol";
import type { PublicHistorySnapshot } from "./store";
import type { Checkpoint } from "../storage/state";

/** Every canonical header identifies both itself and its immediate predecessor.
 * Sparse headers authenticate neither gaps nor the intervening account coverage. */
export function headerHashes(
    points: readonly (Checkpoint | CanonicalBlock | undefined)[],
    conflict = "Compact history checkpoint changed; retry synchronization"
) {
    const known = new Map<bigint, Checkpoint["hash"]>();
    function remember(number: bigint, hash: Checkpoint["hash"]) {
        if (known.has(number) && known.get(number) !== hash) throw Error(conflict);
        known.set(number, hash);
    }
    for (const point of points) {
        if (!point) continue;
        remember(point.number, point.hash);
        if (point.number > 0n && "parentHash" in point)
            remember(point.number - 1n, point.parentHash);
    }
    return known;
}

export function cachedHeaders(snapshot: PublicHistorySnapshot) {
    return headerHashes([
        snapshot.indexedHead,
        snapshot.compactTip,
        snapshot.verifiedFinalized,
        snapshot.through,
        ...(snapshot.coverage ?? []).map((range) => range.block),
        ...snapshot.pages.flatMap((page) => [
            page.block,
            ...(page.fromBlock ? [{ number: page.fromBlock - 1n, hash: page.parentHash }] : []),
        ]),
    ]);
}
