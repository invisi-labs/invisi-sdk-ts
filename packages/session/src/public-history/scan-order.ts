import {
    compactBackfill,
    compactSpan,
    compactObservation,
    CompactHistoryPendingError,
    type CompactHeads,
} from "./compact";
import type { Checkpoint, WalletState, WalletScope, WalletStore } from "../storage/state";
import { highestGap, type CoverageRange } from "./coverage";
import { PublicHistory, type AcquiredHistoryPage, type PublicSyncOptions } from "./history";
import type { PublicHistorySnapshot } from "./store";
export function accountCoverage(
    state: WalletState,
    deployment: bigint
): CoverageRange<Checkpoint>[] {
    return (
        state.discoveryRanges ??
        (state.discoveryThrough ? [{ fromBlock: deployment, block: state.discoveryThrough }] : [])
    );
}
// Account coverage is merged and ordered. Avoid walking every retained range
// for each log when backfilling a fragmented wallet.
function alreadyCovered(ranges: readonly CoverageRange<Checkpoint>[], height: bigint) {
    let lo = 0,
        hi = ranges.length;
    while (lo < hi) {
        const mid = Math.floor((lo + hi) / 2);
        if (ranges[mid]!.block.number < height) lo = mid + 1;
        else hi = mid;
    }
    return lo < ranges.length && ranges[lo]!.fromBlock <= height;
}
export function firstScanRange(
    state: WalletState,
    history: PublicHistorySnapshot,
    deployment: bigint,
    lower: bigint,
    target: bigint,
    size: number,
    reset = false,
    compact = false,
    online = false
):
    | { fromBlock: bigint; toBlock: bigint; direction: "forward" | "backward"; joined?: true }
    | undefined {
    if (lower > target) return undefined;
    const ranges = reset ? [] : accountCoverage(state, deployment),
        highest = ranges.at(-1)?.block.number;
    if (compact) {
        if (highest !== undefined && highest < target) {
            const fromBlock = highest + 1n > lower ? highest + 1n : lower;
            return { fromBlock, toBlock: target, direction: "forward" };
        }
        const gap = highestGap(ranges, lower, target);
        if (!gap) return undefined;
        if (
            online &&
            target - lower < compactSpan &&
            highestGap(ranges, lower, gap.fromBlock - 1n)
        ) {
            const prefix = ranges.find((r) => r.fromBlock <= lower && r.block.number >= lower);
            const fromBlock = prefix ? prefix.block.number + 1n : lower;
            return { fromBlock, toBlock: gap.toBlock, direction: "backward", joined: true };
        }
        return { ...gap, direction: "backward" };
    }
    if (highest !== undefined && highest >= target) {
        const gap = highestGap(ranges, lower, target);
        if (!gap) return undefined;
        return {
            fromBlock:
                gap.toBlock - BigInt(size) + 1n > gap.fromBlock
                    ? gap.toBlock - BigInt(size) + 1n
                    : gap.fromBlock,
            toBlock: gap.toBlock,
            direction: "backward",
        };
    }
    const cached = history.pages
        .filter((page) => page.fromBlock <= target && page.block.number >= lower)
        .at(-1);
    let from =
        highest !== undefined ? highest + 1n : (cached?.fromBlock ?? target - BigInt(size) + 1n);
    if (from < lower) from = lower;
    const end = from + BigInt(size) - 1n;
    return { fromBlock: from, toBlock: end < target ? end : target, direction: "forward" };
}
export async function* priorityPages(
    history: PublicHistory,
    store: WalletStore,
    scope: WalletScope,
    settings: {
        lower: bigint;
        target: bigint;
        observation?: CompactHeads;
        size: number;
        reset?: boolean;
        offline?: boolean;
        signal?: AbortSignal;
        onProgress?: PublicSyncOptions["onProgress"];
    },
    staged?: AcquiredHistoryPage
) {
    const base = await store.readSnapshot(scope),
        snapshot = await history.snapshot();
    const initial = firstScanRange(
        base,
        snapshot,
        history.scope.deploymentBlock,
        settings.lower,
        settings.target,
        settings.size,
        !!settings.reset,
        history.source === "compact",
        !settings.offline
    );
    const refill = settings.offline
        ? undefined
        : {
              pageSize: settings.size,
              ...(settings.observation ? { [compactObservation]: settings.observation } : {}),
              ...(settings.signal ? { signal: settings.signal } : {}),
              ...(settings.onProgress ? { onProgress: settings.onProgress } : {}),
          };
    if (history.source === "compact") {
        // Visit each outstanding interval once. A clipped or still-unindexed
        // suffix is retried only by a subsequent scan, with no cursor.
        let range = initial;
        while (range) {
            const { fromBlock, toBlock, direction } = range;
            const backfill =
                range.joined && refill ? { ...refill, [compactBackfill]: true } : refill;
            const pages =
                direction === "forward"
                    ? history.pages(fromBlock, toBlock, refill, staged)
                    : history.pagesReverse(fromBlock, toBlock, backfill, staged);
            const retained = range.joined
                ? accountCoverage(base, history.scope.deploymentBlock)
                : [];
            let processed = false;
            for await (const page of pages) {
                processed = true;
                if (range.joined) {
                    if (!highestGap(retained, page.fromBlock, page.block.number)) continue;
                    // Keep the shared cache complete. Only the account's discovery
                    // projection omits old logs. Credit replay reads the full page.
                    const logs = page.logs.filter(
                        (log) => !alreadyCovered(retained, log.blockNumber!)
                    );
                    yield { page: { ...page, logs }, direction };
                } else yield { page, direction };
            }
            if (!processed && settings.reset) throw new CompactHistoryPendingError();
            staged = undefined;
            const state = await store.readSnapshot(scope);
            const gap = highestGap(
                accountCoverage(state, history.scope.deploymentBlock),
                settings.lower,
                fromBlock - 1n
            );
            range = gap ? { ...gap, direction: "backward" } : undefined;
        }
        return;
    }
    if (initial?.direction === "forward") {
        for await (const page of history.pages(initial.fromBlock, settings.target, refill, staged))
            yield { page, direction: "forward" as const };
        staged = undefined;
    }
    while (true) {
        settings.signal?.throwIfAborted();
        const state = await store.readSnapshot(scope),
            gap = highestGap(
                accountCoverage(state, history.scope.deploymentBlock),
                settings.lower,
                settings.target
            );
        if (!gap) break;
        for await (const page of history.pagesReverse(gap.fromBlock, gap.toBlock, refill, staged))
            yield { page, direction: "backward" as const };
        staged = undefined;
    }
}
