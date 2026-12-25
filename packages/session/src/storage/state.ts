import type { Hex } from "@invisi-labs/sdk";

import type {
    Checkpoint,
    CreditRecord,
    NoteRecord,
    OperationStatus,
    WalletScope,
} from "@invisi-labs/sdk/session-support";
export { creditReservationKey } from "@invisi-labs/sdk/session-support";
export type {
    Checkpoint,
    OperationStatus,
    ReceiptPosition,
    SpentState,
    WalletScope,
} from "@invisi-labs/sdk/session-support";
export interface StoredNote extends NoteRecord {
    /** Membership authenticated at an observation block; creation provenance is not yet known. */
    origin?: "membership-import";
}
export interface StoredCredit extends CreditRecord {}

export interface OperationRecord {
    id: string;
    status: OperationStatus;
    inputs: string[];
    deadline?: bigint;
    transactionHash?: Hex;
    confirmedAt?: Checkpoint;
    /** Original branch for a frozen, possibly externalized request. */
    submissionCheckpoint?: Checkpoint;
    payload?: unknown;
}

/** A rebuild may visit the page containing an already reserved input last. */
export function isFrozenSubmission(operation: OperationRecord) {
    const saved = operation.payload as
        import("@invisi-labs/sdk/session-support").SavedOperation | undefined;
    return (
        operation.status === "ready" &&
        saved?.externalized &&
        saved.broadcasterAttempted &&
        !!saved.broadcasterRequest
    );
}

export interface WalletState {
    preparationSnapshot?: import("@invisi-labs/sdk/session-support").PreparationSnapshot;
    schemaVersion: 2;
    scope: WalletScope;
    revision: number;
    notes: Record<string, StoredNote>;
    credits: Record<string, StoredCredit>;
    reservations: Record<string, string>;
    operations: Record<string, OperationRecord>;
    /** Last canonical block observed while processing known candidates; never a completeness claim. */
    observedThrough?: Checkpoint;
    /** Completed contiguous RPC discovery ranges; independent of operation reconciliation. */
    discoveryThrough?: Checkpoint;
    recoveryBoundary?: bigint;
    discoveryRanges?: import("../public-history/coverage").CoverageRange<Checkpoint>[];
    creditReplayFrom?: bigint;
    creditReplayThrough?: Checkpoint;
    creditReplayTarget?: Checkpoint;
    creditReplayRevision?: number;
    invalidated?: string;
    publicHistoryGeneration?: number;
    /** Compact candidate metadata is not an independent receipt audit. */
    compactHistory?: true;
    spendIndex?: import("../history/spends").SpendIndex;
    /** Chain timestamp of the last complete independent inventory audit. */
    compactAuditAt?: bigint;
    /** Last authenticated rollback floor for this account, independent of public cache lifetime. */
    compactFinalized?: Checkpoint;
    /** Verified event target, independent of both discovery coverage and the public cache. */
    compactIndexedHead?: Checkpoint;
    /** Pre-reset branch that still needs an online canonical check before sending. */
    compactRebuildCheckpoint?: Checkpoint;
    unresolvedDeliveryCount?: number;
    archiveFenceGeneration?: number;
    /** Authentication ambiguity is retryable and never evidence of an empty account. */
    unresolvedDeliveries?: Record<
        string,
        import("@invisi-labs/sdk/session-support").DeliveryCandidate
    >;
}

export interface WalletStore {
    readonly persistent: boolean;
    /** Finite, synchronous observation of overlapping writes in this store's scope. */
    observeWrites?(scope: WalletScope): { assertCurrent(): void; close(): void };
    restoreReorgedOperations?(
        scope: WalletScope,
        fromBlock: bigint,
        generation?: number
    ): Promise<void>;
    readSummary?(scope: WalletScope): Promise<WalletState>;
    readRecords?(
        scope: WalletScope,
        query: import("./record-wallet").WalletRecordQuery
    ): Promise<import("./record-wallet").WalletRecordPage>;
    readSnapshot(scope: WalletScope): Promise<WalletState>;
    /** Pure synchronous mutation; an optimistic persistent adapter may retry it. */
    transaction<T>(scope: WalletScope, action: (draft: WalletState) => T): Promise<T>;
}

export interface BalanceSnapshot {
    tokenAddress: Hex;
    scope: WalletScope;
    checkedThrough: Checkpoint | null;
    confirmedKnown: bigint;
    reserved: bigint;
    availableKnown: bigint | null;
    invalidated: boolean;
}

export function walletRequiresResync(state: WalletState): boolean {
    return !!state.invalidated || !!state.compactRebuildCheckpoint;
}

export function walletBalance(state: WalletState, tokenAddress: Hex): BalanceSnapshot {
    let confirmedKnown = 0n;
    let reserved = 0n;
    const invalidated = walletRequiresResync(state);
    let unknown = invalidated || Object.keys(state.unresolvedDeliveries ?? {}).length > 0;
    const records = Object.values(state.notes).filter(
        (r) => r.note.tokenAddress === BigInt(tokenAddress)
    );
    const points = records.map((record) => record.checkedThrough);
    let checkedThrough: Checkpoint | null = null;
    if (
        records.length &&
        points.every((point) => point !== undefined) &&
        records.every((record) => record.spent !== "unknown")
    ) {
        checkedThrough = points.reduce((earliest, point) =>
            point!.number < earliest!.number ? point : earliest
        )!;
    } else if (!records.length) {
        checkedThrough = state.observedThrough ?? null;
    }
    if (!records.length && !checkedThrough) {
        unknown = true;
    }
    for (const [id, record] of Object.entries(state.notes)) {
        if (record.note.tokenAddress !== BigInt(tokenAddress)) continue;
        if (record.spent !== "spent") {
            confirmedKnown += record.note.amount;
            if (record.spent === "unknown") {
                unknown = true;
            }
            if (state.reservations[id]) {
                reserved += record.note.amount;
            }
        }
    }
    return {
        tokenAddress,
        scope: { ...state.scope },
        checkedThrough: invalidated ? null : checkedThrough ? { ...checkedThrough } : null,
        confirmedKnown,
        reserved,
        availableKnown: unknown ? null : confirmedKnown - reserved,
        invalidated,
    };
}

/** Balances are listed by asset; amounts from different tokens are never added. */
export function walletBalances(state: WalletState): BalanceSnapshot[] {
    const tokens = new Set(
        Object.values(state.notes).map(
            (r) => `0x${r.note.tokenAddress.toString(16).padStart(40, "0")}` as Hex
        )
    );
    return [...tokens].sort().map((token) => walletBalance(state, token));
}
