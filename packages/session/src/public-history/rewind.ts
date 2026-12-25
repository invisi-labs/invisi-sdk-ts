import { rewindSpends } from "../history/spends";
import { failDraft, localDraft } from "../inventory/reservations";
import {
    creditReservationKey,
    type Checkpoint,
    type WalletScope,
    type WalletState,
    type WalletStore,
} from "../storage/state";
import type { PublicHistory } from "./history";
import type { PublicHistorySnapshot } from "./store";
import { accountCoverage } from "./scan-order";
import { cachedHeaders } from "./checkpoints";

export const receiptAuditRequired = "Receipt audit requires rebuilding from deployment";
export const publicHistoryChanged = "Public history changed; rebuild inventory from canonical data";
export const canonicalHistoryChanged =
    "Canonical history changed; rebuild inventory from canonical data";
const legacyOperationConflict = "Canonical operation checkpoint changed; full resync required";
const recovering = "Recovering compact history after a canonical branch change";

/** Use only the part of each *already discovered* interval below the fork.
 * A public checkpoint is never evidence that a wallet visited a gap. */
function truncate(
    state: WalletState,
    deployment: bigint,
    from: bigint,
    anchor: Checkpoint | undefined
) {
    rewindSpends(state, from);
    const prior = accountCoverage(state, deployment);
    const ranges = prior
        .filter((range) => range.fromBlock < from)
        .map((range) =>
            range.block.number < from
                ? range
                : {
                      fromBlock: range.fromBlock,
                      block: { number: anchor!.number, hash: anchor!.hash },
                  }
        );
    state.discoveryRanges = ranges;
    if (ranges[0]?.fromBlock === deployment) state.discoveryThrough = { ...ranges[0].block };
    else delete state.discoveryThrough;
    if (!anchor || (state.recoveryBoundary !== undefined && state.recoveryBoundary < deployment))
        delete state.recoveryBoundary;
    else if (state.recoveryBoundary !== undefined && state.recoveryBoundary > from)
        state.recoveryBoundary = from;
    delete state.preparationSnapshot;
    delete state.observedThrough;
    delete state.compactRebuildCheckpoint;

    for (const rows of [state.notes, state.credits]) {
        for (const [key, record] of Object.entries(rows)) {
            if (record.blockNumber >= from) {
                delete rows[key];
                continue;
            }
            if (!record.checkedThrough || record.checkedThrough.number >= from) {
                record.spent = "unknown";
                delete record.checkedThrough;
                if ("role" in record) {
                    delete record.grantStatus;
                    delete record.revoked;
                }
            }
        }
    }
    for (const [id, delivery] of Object.entries(state.unresolvedDeliveries ?? {}))
        if (delivery.blockNumber >= from) delete state.unresolvedDeliveries![id];
    delete state.unresolvedDeliveryCount;

    // Older missing parents keep their original replay range. Replay the new
    // tail in order even if the wallet discovers the replacement in reverse.
    const resume = state.creditReplayFrom;
    delete state.creditReplayThrough;
    delete state.creditReplayTarget;
    // A fork above the discovery tip only invalidates the later spent and
    // grant observations. It cannot require replay of an unindexed block.
    if (!Object.keys(state.credits).length) delete state.creditReplayFrom;
    else if (resume !== undefined && resume < from) state.creditReplayFrom = resume;
    else if (prior.some((range) => range.block.number >= from)) state.creditReplayFrom = from;
    else delete state.creditReplayFrom;
    state.creditReplayRevision = (state.creditReplayRevision ?? 0) + 1;

    // First restore ALL outstanding claims. Only then decide whether a
    // local draft can survive, so journal order cannot release a payment.
    const drafts = [];
    const claimed = new Set<string>();
    for (const operation of Object.values(state.operations)) {
        if (
            operation.confirmedAt &&
            operation.confirmedAt.number < from &&
            operation.status === "confirmed"
        )
            continue;
        if (
            ["failed", "expired"].includes(operation.status) &&
            !(operation.payload as { externalized?: boolean } | undefined)?.externalized
        )
            continue;
        const saved = localDraft(operation);
        if (saved) {
            drafts.push({ operation, saved });
            continue;
        }
        operation.status = "reorged";
        delete operation.confirmedAt;
        for (const id of operation.inputs) {
            claimed.add(id);
            state.reservations[id] ??= operation.id;
        }
    }
    for (const { operation, saved } of drafts) {
        if (
            saved.plan.preparedAt?.number < from &&
            operation.inputs.every(
                (id) =>
                    !claimed.has(id) &&
                    (state.notes[id] ||
                        Object.values(state.credits).some(
                            (credit) => creditReservationKey(credit.commitment) === id
                        ))
            )
        )
            continue;
        failDraft(state, operation, saved);
    }
}

function walletPoints(state: WalletState, deployment: bigint) {
    const points = accountCoverage(state, deployment).map((range) => range.block);
    if (state.observedThrough) points.push(state.observedThrough);
    if (state.compactIndexedHead) points.push(state.compactIndexedHead);
    if (state.compactRebuildCheckpoint) points.push(state.compactRebuildCheckpoint);
    return points;
}

// Only use endpoints checked by PublicHistory.validateCanonical() to skip a
// native read. Parent links and retained pages can still prove a conflict.
function cachedHashes(snapshot: PublicHistorySnapshot) {
    const known = new Map(
        (snapshot.coverage ?? []).map((range) => [range.block.number, range.block.hash])
    );
    for (const point of [snapshot.compactTip, snapshot.indexedHead, snapshot.verifiedFinalized])
        if (point) known.set(point.number, point.hash);
    return known;
}

/** A new cache can restart at exactly the old generation. Compare the
 * authenticated hashes we have in common, even on a fully offline rebuild. */
function cachedFork(state: WalletState, snapshot: PublicHistorySnapshot, deployment: bigint) {
    const known = cachedHeaders(snapshot);
    const stable = state.compactFinalized;
    if (stable && known.has(stable.number) && known.get(stable.number) !== stable.hash)
        throw Error("Compact finalized checkpoint conflict");
    for (const point of walletPoints(state, deployment)) {
        const hash = known.get(point.number);
        if (hash && hash !== point.hash) {
            if (stable && point.number <= stable.number)
                throw Error("Compact history conflicts with finalized data");
            return point;
        }
    }
}

/** Keep the old branch identity until its latest observation can be checked.
 * A later, unrelated public tip alone cannot establish ancestry offline. */
export function offlineRebuildCheckpoint(
    state: WalletState,
    snapshot: PublicHistorySnapshot,
    deployment: bigint,
    reset: boolean
) {
    if (state.compactRebuildCheckpoint) return state.compactRebuildCheckpoint;
    let previous: Checkpoint | undefined;
    for (const point of walletPoints(state, deployment))
        if (!previous || point.number > previous.number) previous = point;
    if (!previous || (state.compactFinalized && previous.number <= state.compactFinalized.number))
        return;
    // An attached page can authenticate its immediate predecessor. For a
    // destructive rebuild retain the previous identity until a direct match.
    const known = reset ? cachedHashes(snapshot) : cachedHeaders(snapshot);
    if (known.get(previous.number) !== previous.hash) return previous;
}

/** Restoration is restartable: private state stays fenced until archived
 * observations and journals have been brought back into the active set. */
export async function recoverCompactWallet(
    history: PublicHistory,
    store: WalletStore,
    scope: WalletScope,
    state: WalletState,
    snapshot: PublicHistorySnapshot,
    verified?: ReturnType<typeof cachedHashes>
) {
    const previous = state.publicHistoryGeneration;
    if (
        (state.invalidated &&
            state.invalidated !== recovering &&
            state.invalidated !== publicHistoryChanged &&
            state.invalidated !== legacyOperationConflict &&
            state.invalidated !== canonicalHistoryChanged) ||
        (!verified && (history.source !== "compact" || !state.compactHistory)) ||
        previous === undefined
    )
        return false;
    const deployment = history.scope.deploymentBlock;
    const publicFork = snapshot.compactRewind && previous < snapshot.generation;
    const conflict = cachedFork(state, snapshot, deployment);
    if (!verified && !publicFork && state.invalidated !== recovering && !conflict) return false;
    const known = verified ?? cachedHeaders(snapshot);
    const points = walletPoints(state, deployment);
    if (
        !verified &&
        publicFork &&
        !state.invalidated &&
        !conflict &&
        points.length &&
        points.every(
            (point) =>
                known.get(point.number) === point.hash ||
                (state.compactFinalized && point.number <= state.compactFinalized.number)
        )
    ) {
        // Another cache can have rewound entirely above the wallet's last
        // observation. The matching hashes allow frozen recovery to continue.
        await store.transaction(scope, (draft) => {
            if (draft.revision !== state.revision)
                throw Error("wallet changed during cache replacement");
            draft.publicHistoryGeneration = snapshot.generation;
            delete draft.preparationSnapshot;
        });
        return true;
    }
    // An adjacent mismatch on a replacement cache already precludes
    // spending. Preserve the private endpoint for online reconciliation,
    // even if an offline rebuild replaces all current discovery ranges.
    if (
        !verified &&
        !publicFork &&
        conflict &&
        !cachedHashes(snapshot).has(conflict.number) &&
        state.invalidated !== recovering
    ) {
        if (state.compactRebuildCheckpoint) return false;
        await store.transaction(scope, (draft) => {
            if (draft.revision !== state.revision)
                throw Error("wallet changed during compact branch check");
            draft.compactRebuildCheckpoint = { ...conflict };
            delete draft.preparationSnapshot;
        });
        return true;
    }
    // A generation belongs to one public store. Its rewind header can only
    // preserve a private range when that wallet independently knew the hash.
    const mismatch = points
        .filter((point) => known.has(point.number) && known.get(point.number) !== point.hash)
        .sort((a, b) => (a.number < b.number ? -1 : 1))[0];
    const common = accountCoverage(state, deployment)
        .map((range) => range.block)
        .filter(
            (point) =>
                (!mismatch || point.number < mismatch.number) &&
                known.get(point.number) === point.hash
        )
        .at(-1);
    const anchor =
        state.compactFinalized && state.compactFinalized.number >= deployment
            ? state.compactFinalized
            : common;
    const from = anchor ? anchor.number + 1n : deployment;
    const target = state.compactIndexedHead;
    const canonicalTarget = target && known.get(target.number);
    if (state.invalidated !== recovering)
        await store.transaction(scope, (draft) => {
            if (
                draft.revision !== state.revision ||
                draft.publicHistoryGeneration !== previous ||
                draft.invalidated !== state.invalidated
            )
                throw Error("wallet changed during fork recovery");
            draft.invalidated = recovering;
            delete draft.preparationSnapshot;
        });
    await store.restoreReorgedOperations?.(scope, from, snapshot.generation);
    if ((await history.snapshot()).generation !== snapshot.generation)
        throw Error("public history changed during fork recovery");
    await store.transaction(scope, (draft) => {
        if (draft.publicHistoryGeneration !== previous || draft.invalidated !== recovering)
            throw Error("wallet changed during fork recovery");
        truncate(draft, deployment, from, anchor);
        // A later spent observation can fork above the index. Discard an
        // older goal only when its own hash is known to be off-chain.
        if (target && canonicalTarget && canonicalTarget !== target.hash)
            delete draft.compactIndexedHead;
        draft.publicHistoryGeneration = snapshot.generation;
        draft.archiveFenceGeneration = snapshot.generation;
        delete draft.invalidated;
    });
    return true;
}

/** Cross-check the private branch even when another wallet has replaced or
 * advanced the shared history. Never rewind the new public branch because
 * an offline account retained a stale checkpoint. */
export async function reconcileCompactWallet(
    history: PublicHistory,
    store: WalletStore,
    scope: WalletScope
) {
    const reader = history.options.reader;
    let state = await store.readSnapshot(scope);
    const stable = state.compactFinalized;
    if (
        history.source === "receipts" &&
        !stable &&
        !state.compactHistory &&
        !state.compactIndexedHead &&
        !state.compactRebuildCheckpoint
    )
        return state;
    if (stable) {
        const canonical = await reader.getBlock(stable.number);
        if (canonical.number !== stable.number || canonical.hash !== stable.hash)
            throw Error("Compact finalized checkpoint conflict");
    }
    const snapshot = await history.validateCanonical();
    if (state.publicHistoryGeneration !== snapshot.generation)
        state = await store.readSnapshot(scope);
    // Switching discovery sources requires a receipt rebuild but does not
    // establish a fork. Check the wallet's original evidence before clearing it.
    if (state.invalidated === receiptAuditRequired) delete state.invalidated;
    if (
        !state.compactHistory &&
        !state.compactIndexedHead &&
        !stable &&
        !accountCoverage(state, history.scope.deploymentBlock).length
    )
        return state;
    const known =
        history.source === "compact"
            ? cachedHashes(snapshot)
            : new Map<bigint, Checkpoint["hash"]>();
    const points = walletPoints(state, history.scope.deploymentBlock);
    let changed =
        state.invalidated === recovering ||
        state.invalidated === canonicalHistoryChanged ||
        state.invalidated === legacyOperationConflict;
    for (const point of points) {
        if (stable && point.number <= stable.number) continue;
        let canonical = known.get(point.number);
        if (!canonical) {
            let block;
            try {
                block = await reader.getBlock(point.number);
            } catch (error) {
                // A goal is not coverage. A short replica need not be able to
                // read it before filling earlier gaps. Never lower it on lag.
                if (
                    point === state.compactIndexedHead &&
                    reader.getLatestBlockNumber &&
                    point.number > (await reader.getLatestBlockNumber())
                )
                    continue;
                throw error;
            }
            if (block.number !== point.number) throw Error("Invalid compact account header");
            canonical = block.hash;
            known.set(point.number, canonical);
        }
        if (canonical !== point.hash) changed = true;
    }
    if (
        (history.source === "compact" ||
            (!state.compactHistory && state.compactRebuildCheckpoint)) &&
        !changed &&
        (state.compactRebuildCheckpoint || state.publicHistoryGeneration !== snapshot.generation) &&
        (!state.invalidated || state.invalidated === publicHistoryChanged)
    ) {
        // Cache generations are local counters. All private checkpoints still
        // match, so rebind without discarding an outstanding target or payment.
        await store.transaction(scope, (draft) => {
            if (draft.revision !== state.revision)
                throw Error("wallet changed during cache replacement");
            draft.publicHistoryGeneration = snapshot.generation;
            delete draft.compactRebuildCheckpoint;
            delete draft.preparationSnapshot;
            delete draft.invalidated;
        });
        return store.readSnapshot(scope);
    }
    if (changed && (await recoverCompactWallet(history, store, scope, state, snapshot, known)))
        return store.readSnapshot(scope);
    return state;
}
