import type { SavedOperation } from "@invisi-labs/sdk/session-support";
import {
    walletRequiresResync,
    creditReservationKey,
    type OperationRecord,
    type WalletScope,
    type WalletState,
    type WalletStore,
} from "../storage/state";

/** More than one externalized operation may become uncertain on a fork.
 * A reservation has one visible owner, but it must outlive every claimant. */
export function releaseOperationInputs(state: WalletState, operation: OperationRecord) {
    for (const id of operation.inputs) {
        if (state.reservations[id] !== operation.id) continue;
        const replacement = Object.values(state.operations).find(
            (other) =>
                other.id !== operation.id &&
                other.inputs.includes(id) &&
                ["submitted", "uncertain", "reorged"].includes(other.status)
        );
        if (replacement) state.reservations[id] = replacement.id;
        else delete state.reservations[id];
    }
}

export function localDraft(operation: OperationRecord) {
    const saved = operation.payload as SavedOperation | undefined;
    if (
        operation.status === "prepared" &&
        !operation.transactionHash &&
        !operation.confirmedAt &&
        saved?.plan?.version === 1 &&
        saved.plan.id === operation.id &&
        Number.isSafeInteger(saved.generation) &&
        saved.generation >= 0 &&
        saved.generation < Number.MAX_SAFE_INTEGER &&
        !saved.claim &&
        !saved.externalized &&
        !saved.call &&
        !saved.proof &&
        !saved.broadcasterSubmissionId &&
        !saved.broadcasterAttempted &&
        !saved.broadcasterAttemptToken &&
        !saved.broadcasterRequest
    )
        return saved;
    return undefined;
}

export function failDraft(state: WalletState, operation: OperationRecord, saved: SavedOperation) {
    operation.status = "failed";
    delete saved.broadcasterRefusal;
    saved.generation++;
    releaseOperationInputs(state, operation);
}

export function reserveInputs(
    store: WalletStore,
    scope: WalletScope,
    operationId: string,
    inputs: readonly string[]
): Promise<void> {
    if (!operationId.length || new Set(inputs).size !== inputs.length)
        throw new Error("invalid operation/input identifiers");
    const copied = [...inputs];
    return store.transaction(scope, (state) => {
        if (walletRequiresResync(state)) throw new Error("wallet state requires canonical resync");
        if (state.operations[operationId]) throw new Error("operation already exists");
        const ids = copied.map((id) =>
            state.credits[id] ? creditReservationKey(state.credits[id]!.commitment) : id
        );
        if (new Set(ids).size !== ids.length) throw new Error("duplicate underlying input");
        for (const id of ids) {
            const records = state.notes[id]
                ? [state.notes[id]!]
                : Object.values(state.credits).filter(
                      (record) => creditReservationKey(record.commitment) === id
                  );
            if (
                !records.length ||
                records.some((input) => input.spent !== "unspent") ||
                state.reservations[id]
            )
                throw new Error("input unavailable or spent state unknown");
        }
        state.operations[operationId] = {
            id: operationId,
            status: "prepared",
            inputs: ids,
        };
        for (const id of ids) state.reservations[id] = operationId;
    });
}
export function releaseInputs(
    store: WalletStore,
    scope: WalletScope,
    operationId: string
): Promise<void> {
    return store.transaction(scope, (state) => {
        const operation = state.operations[operationId];
        if (!operation) throw new Error("unknown operation");
        if (
            (operation.payload as { externalized?: boolean; claim?: unknown } | undefined)
                ?.externalized ||
            (operation.payload as { claim?: unknown } | undefined)?.claim ||
            ["submitted", "uncertain", "reorged"].includes(operation.status)
        )
            throw new Error("submitted or uncertain inputs require chain reconciliation");
        releaseOperationInputs(state, operation);
        operation.status = "failed";
    });
}
