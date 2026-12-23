import type { CanonicalBlock } from "@invisi-labs/protocol";
import type { Hex } from "@invisi-labs/protocol/contracts";
import { walletRequiresResync, type WalletState } from "../storage/state";
import type { PublicHistoryScope, PublicHistorySnapshot } from "../public-history/store";
import { accountCoverage, firstScanRange } from "../public-history/scan-order";
import { compactSpan } from "../public-history/compact";
export function missingRanges(
    ranges: ReturnType<typeof accountCoverage>,
    from: bigint,
    to: bigint
): { fromBlock: bigint; toBlock: bigint }[] {
    const gaps: { fromBlock: bigint; toBlock: bigint }[] = [];
    let next = from;
    for (const range of ranges) {
        if (range.block.number < next) continue;
        if (range.fromBlock > to) break;
        if (range.fromBlock > next)
            gaps.push({
                fromBlock: next,
                toBlock: range.fromBlock - 1n < to ? range.fromBlock - 1n : to,
            });
        if (range.block.number >= next) next = range.block.number + 1n;
    }
    if (next <= to) gaps.push({ fromBlock: next, toBlock: to });
    return gaps;
}
function blockProgress(ranges: ReturnType<typeof accountCoverage>, from: bigint, to: bigint) {
    const totalBlocks = to >= from ? to - from + 1n : 0n;
    let scannedBlocks = 0n;
    for (const range of ranges) {
        const start = range.fromBlock > from ? range.fromBlock : from,
            end = range.block.number < to ? range.block.number : to;
        if (end >= start) scannedBlocks += end - start + 1n;
    }
    return {
        fromBlock: from,
        toBlock: to,
        totalBlocks,
        scannedBlocks,
        complete: scannedBlocks === totalBlocks,
        ratio: totalBlocks === 0n ? null : Number((scannedBlocks * 10_000n) / totalBlocks) / 10_000,
        unit: "blocks" as const,
    };
}
function needsBranchCheck(state: WalletState, compactGeneration?: number) {
    return (
        walletRequiresResync(state) ||
        (compactGeneration !== undefined &&
            state.publicHistoryGeneration !== undefined &&
            state.publicHistoryGeneration !== compactGeneration)
    );
}
export function scanStatus(
    state: WalletState,
    history: PublicHistorySnapshot,
    scope: PublicHistoryScope
) {
    const invalidated = needsBranchCheck(state, scope.compact ? history.generation : undefined);
    const ranges = invalidated ? [] : accountCoverage(state, scope.deploymentBlock);
    const accountTarget = !invalidated ? state.compactIndexedHead : undefined;
    const publicTarget =
        history.indexedHead ??
        (scope.compact ? undefined : (history.coverage?.at(-1)?.block ?? history.through));
    const indexed =
        accountTarget && (!publicTarget || accountTarget.number > publicTarget.number)
            ? accountTarget
            : publicTarget;
    const knownHead =
        (scope.compact || accountTarget) &&
        indexed &&
        (!history.knownHead || indexed.number > history.knownHead.number)
            ? indexed
            : (history.knownHead ?? indexed);
    const chainHeight = knownHead?.number ?? null,
        indexedHeight = indexed?.number ?? null,
        maxScanned = ranges.at(-1)?.block;
    const unresolvedCount =
        state.unresolvedDeliveryCount ?? Object.keys(state.unresolvedDeliveries ?? {}).length;
    const fully = invalidated ? null : (state.discoveryThrough ?? null);
    // A completed page establishes coverage only. A stale or clipped endpoint
    // must never suppress newer indexed heights from the next scan.
    const target = scope.compact ? indexed : knownHead;
    const scanHeight = indexedHeight;
    const progressHeight = scope.compact ? scanHeight : chainHeight;
    const gaps =
        progressHeight === null ? [] : missingRanges(ranges, scope.deploymentBlock, progressHeight);
    const scanComplete =
        !invalidated &&
        target !== undefined &&
        fully?.number === target.number &&
        fully.hash === target.hash &&
        (!scope.compact || gaps.length === 0);
    const isSynced = scanComplete && state.creditReplayFrom === undefined;
    const first =
        scanHeight === null
            ? undefined
            : firstScanRange(
                  state,
                  history,
                  scope.deploymentBlock,
                  scope.deploymentBlock,
                  scanHeight,
                  100,
                  !!scope.compact && invalidated,
                  !!scope.compact
              );
    // Suggestions describe whole gaps. Before the first commit, only the
    // first RPC window of a backward gap belongs to recent discovery.
    const saved = scope.compact && invalidated ? undefined : state.recoveryBoundary;
    let boundary =
        saved ??
        first?.fromBlock ??
        (scanHeight !== null && fully ? fully.number + 1n : scope.deploymentBlock);
    if (
        scope.compact &&
        saved === undefined &&
        first?.direction === "backward" &&
        first.toBlock - boundary >= compactSpan
    )
        boundary = first.toBlock - compactSpan + 1n;
    if (scope.compact && boundary < scope.deploymentBlock) boundary = scope.deploymentBlock;
    if (scope.compact && scanHeight !== null && boundary > scanHeight + 1n)
        boundary = scanHeight + 1n;
    const suggestions: { fromBlock: bigint; toBlock: bigint; direction: "forward" | "backward" }[] =
        [];
    if (first?.direction === "forward")
        suggestions.push({
            fromBlock: first.fromBlock,
            toBlock: scanHeight!,
            direction: "forward",
        });
    const olderTo = first?.direction === "forward" ? first.fromBlock - 1n : scanHeight;
    if (olderTo !== null)
        for (const gap of missingRanges(ranges, scope.deploymentBlock, olderTo).reverse())
            suggestions.push({ ...gap, direction: "backward" });
    const nextAction = invalidated
        ? "rebuild"
        : scanHeight === null
          ? "discover-head"
          : (maxScanned?.number ?? scope.deploymentBlock - 1n) < scanHeight
            ? "update-head"
            : suggestions.length
              ? "recover-history"
              : state.creditReplayFrom !== undefined
                ? "recover-credit"
                : unresolvedCount
                  ? "retry-unresolved"
                  : !isSynced
                    ? "wait-for-indexer"
                    : "none";
    return {
        publicThrough: history.through ?? null,
        accountThrough: fully,
        unresolvedCount,
        assetCompleteness:
            isSynced && !unresolvedCount ? ("complete" as const) : ("unknown" as const),
        invalidated,
        recoveryStartHeight: scope.deploymentBlock,
        recoveryBoundary: boundary,
        chainHeight,
        indexedHeight,
        ...(scope.compact
            ? { finalizedHeight: invalidated ? null : (history.verifiedFinalized?.number ?? null) }
            : {}),
        maxScannedHeight: maxScanned?.number ?? null,
        fullyScannedHeight: fully?.number ?? null,
        scanComplete,
        isSynced,
        unscannedRanges: gaps,
        suggestedScanRanges: suggestions,
        nextAction,
        creditRecoveryPending: state.creditReplayFrom !== undefined,
        progress:
            progressHeight === null
                ? null
                : {
                      recent: blockProgress(ranges, boundary, progressHeight),
                      recovery: blockProgress(ranges, scope.deploymentBlock, boundary - 1n),
                      overall: blockProgress(ranges, scope.deploymentBlock, progressHeight),
                  },
    };
}
/** Eligibility of known inputs, independent of whether historical discovery is complete. */
export function fundsStatus(
    state: WalletState,
    token: Hex,
    head?: import("../storage/state").Checkpoint,
    compactGeneration?: number
) {
    const invalidated = needsBranchCheck(state, compactGeneration);
    let spendableKnown = 0n,
        reservedKnown = 0n;
    let checkedThrough: import("../storage/state").Checkpoint | null = null;
    for (const [id, record] of Object.entries(state.notes)) {
        if (record.note.tokenAddress !== BigInt(token)) continue;
        if (state.reservations[id] && record.spent !== "spent") reservedKnown += record.note.amount;
        if (record.spent !== "unspent" || !record.checkedThrough || state.reservations[id])
            continue;
        if (
            head &&
            (record.checkedThrough.number !== head.number ||
                record.checkedThrough.hash !== head.hash)
        )
            continue;
        if (invalidated) continue;
        spendableKnown += record.note.amount;
        if (!checkedThrough || record.checkedThrough.number < checkedThrough.number)
            checkedThrough = { ...record.checkedThrough };
    }
    return {
        tokenAddress: token,
        spendableKnown,
        reservedKnown,
        checkedThrough,
        areFundsSpendable: !invalidated && spendableKnown > 0n,
        requiresPreparationValidation: true as const,
        invalidated,
    };
}

export type WalletScanStatus = ReturnType<typeof scanStatus>;
export type WalletFundsStatus = ReturnType<typeof fundsStatus>;
