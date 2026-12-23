import { cachedHeaders, headerHashes } from "../public-history/checkpoints";
import type { Checkpoint, OperationRecord, WalletState } from "../storage/state";
import type { OperationRuntime, SavedOperation } from "./operation-types";

/** Keep the original input branch with the frozen packet. A later reset,
 * cache replacement or switch to receipt discovery may replace wallet cursors. */
export function submissionCheckpoint(
    runtime: OperationRuntime,
    state: WalletState,
    saved: SavedOperation
): Checkpoint | undefined {
    if (
        runtime.options.publicHistory?.source !== "compact" &&
        !state.compactHistory &&
        !state.compactFinalized &&
        !state.compactIndexedHead &&
        !state.discoveryThrough &&
        !state.discoveryRanges?.length &&
        !saved.plan.inputs.length &&
        !saved.plan.credit?.inputs.length
    )
        return;
    let latest: Checkpoint = saved.plan.preparedAt;
    for (const point of [
        state.observedThrough,
        state.discoveryRanges?.at(-1)?.block ?? state.discoveryThrough,
        state.compactIndexedHead,
    ])
        if (point && point.number > latest.number) latest = point;
    return { number: latest.number, hash: latest.hash };
}

export class SubmissionBranchChanged extends Error {
    constructor() {
        super("wallet submission branch changed; reconcile the original payment");
    }
}

/** The frozen request remains idempotent only on its original branch.
 * Read the native reader directly, including after the last journal write. */
export async function checkSubmissionBranch(
    runtime: OperationRuntime,
    state: WalletState,
    record: OperationRecord,
    saved: SavedOperation,
    direct = false
) {
    const history = runtime.options.publicHistory;
    const checkpoints = [
        saved.plan.preparedAt,
        record.submissionCheckpoint,
        state.compactFinalized,
        state.compactIndexedHead,
        state.discoveryRanges?.at(-1)?.block ?? state.discoveryThrough,
        state.observedThrough,
    ];
    const points = new Map<bigint, Checkpoint["hash"]>();
    for (const point of checkpoints) {
        if (!point) continue;
        if (points.has(point.number) && points.get(point.number) !== point.hash)
            throw new SubmissionBranchChanged();
        points.set(point.number, point.hash);
    }
    if (history) {
        const snapshot = await history.snapshot();
        if (
            state.publicHistoryGeneration !== undefined &&
            snapshot.generation !== state.publicHistoryGeneration
        )
            throw Error("wallet public history changed during submission");
        const cached = cachedHeaders(snapshot);
        for (const [number, hash] of points)
            if (cached.has(number) && cached.get(number) !== hash)
                throw new SubmissionBranchChanged();
    }
    if (!direct && !record.submissionCheckpoint && !submissionCheckpoint(runtime, state, saved))
        return;
    const headers = await Promise.all(
        [...points].map(async ([number, hash]) => {
            const block = await runtime.reader.getBlock(number);
            if (block.number !== number || block.hash !== hash) throw new SubmissionBranchChanged();
            return block;
        })
    );
    headerHashes(headers);
}
