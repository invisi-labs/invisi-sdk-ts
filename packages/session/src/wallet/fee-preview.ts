import type {
    CanonicalBlock,
    ChainReader,
    Membership,
    ProtocolDataProvider,
} from "@invisi-labs/protocol";
import { sameCanonicalBlock } from "@invisi-labs/protocol";
import type { Hex } from "@invisi-labs/protocol/contracts";
import {
    estimateOperationGas,
    exportBroadcasterIntent,
    PreparationReads,
    TransactionPreparation,
} from "@invisi-labs/sdk/session-support";
import type {
    OperationRuntime,
    TransferPreparation,
    ShieldPreparation,
} from "../operations/operation-types";
import { compactPublisher } from "../public-history/compact";
import type { PublicHistory } from "../public-history/history";
import { walletRequiresResync, type WalletState, type WalletStore } from "../storage/state";
import { previewMemberships } from "../sync/preparation-capture";

export interface FeePreview {
    gas: ReturnType<typeof estimateOperationGas>;
    intent: ReturnType<typeof exportBroadcasterIntent>;
    deadline: bigint;
    proofCapacity?: number;
}

// The preparation engine still authenticates each opening, Merkle path and
// selection. Only the selected paths and their dynamic facts enter this view.
function previewReads(runtime: OperationRuntime, state: WalletState, history?: PublicHistory) {
    const publisher = history?.source === "compact" && compactPublisher(history.options);
    if (!publisher) return new PreparationReads(runtime.reader, runtime.options.protocolRpc);

    const paths = previewMemberships(runtime.options.wallet);
    const compact = publisher.rpc.compactMembershipProvider();
    const roots = new Map<bigint, Hex>();
    const spent = new Map<Hex, boolean>();
    let anchor: CanonicalBlock | undefined;
    const getMemberships: NonNullable<ProtocolDataProvider["getMemberships"]> = async (
        context,
        inputs,
        block
    ) => {
        const retained: Membership[] = [];
        const ids: Hex[] = [];
        const capability = runtime.options.wallet.exportNullifier();
        for (const input of inputs) {
            const note = state.notes[input.commitment];
            if (
                !note ||
                note.spent !== "unspent" ||
                state.reservations[input.commitment] ||
                note.treeId !== input.treeId ||
                note.leafIndex !== input.leafIndex ||
                note.blockNumber > block.number
            )
                throw Error("unavailable or mismatched preview input");
            const proof = paths.membership(input);
            if (!proof || (roots.has(input.treeId) && roots.get(input.treeId) !== proof.root))
                break;
            roots.set(input.treeId, proof.root);
            retained.push(proof);
            ids.push(
                await capability.compute(
                    context.chainId,
                    BigInt(context.protocolAddress),
                    input.commitment,
                    note.note.nonce
                )
            );
        }
        if (retained.length === inputs.length) {
            if (new Set(ids).size !== ids.length) throw Error("duplicate preview nullifier");
            const local =
                state.compactHistory &&
                state.compactAuditAt !== undefined &&
                state.compactAuditAt <= block.timestamp &&
                block.timestamp - state.compactAuditAt < 300n &&
                state.observedThrough?.number === block.number &&
                state.observedThrough.hash === block.hash &&
                inputs.every((input, i) => {
                    const point = state.notes[input.commitment]!.checkedThrough;
                    return (
                        point?.number === block.number &&
                        point.hash === block.hash &&
                        sameCanonicalBlock(retained[i]!.block, block)
                    );
                });
            const facts = local
                ? { known: [...roots.values()].map(() => true), spent: ids.map(() => false) }
                : await publisher.reader.previewNoteFacts(
                      context,
                      [...roots].map(([treeId, root]) => ({ treeId, root })),
                      ids,
                      block
                  );
            if ("block" in facts && !sameCanonicalBlock(facts.block, block))
                throw Error("preview block mismatch");
            if (facts.spent.length !== ids.length || facts.spent.some((value) => value !== false))
                throw Error("selected input spent or invalid spent-state response");
            if (
                facts.known.length !== roots.size ||
                facts.known.some((value) => typeof value !== "boolean")
            )
                throw Error("invalid preview root response");
            if (facts.known.every(Boolean)) {
                anchor = block;
                ids.forEach((id) => spent.set(id, false));
                return retained.map((proof) => ({ ...proof, block }));
            }
        }
        // Refresh missing, expired or mixed roots. A failed trusted read must
        // reject the preview and never be reinterpreted as a cache miss.
        const proofs = await compact.getMemberships!(context, inputs, block);
        proofs.forEach((proof, i) => paths.rememberMembership(inputs[i]!, proof));
        return proofs;
    };
    const isKnownRoot: ChainReader["isKnownRoot"] = async (context, tree, root, block) =>
        anchor && sameCanonicalBlock(anchor, block) && roots.get(tree) === root
            ? true
            : runtime.reader.isKnownRoot(context, tree, root, block);
    const isSpent: ChainReader["isSpent"] = async (context, ids, block) =>
        anchor && sameCanonicalBlock(anchor, block) && ids.every((id) => spent.has(id))
            ? ids.map((id) => spent.get(id)!)
            : publisher.reader.getCompactSpent(context, ids, block);
    const reader = new Proxy(runtime.reader, {
        get(target, property) {
            if (property === "isSpent") return isSpent;
            if (property === "isKnownRoot") return isKnownRoot;
            const value = Reflect.get(target, property, target);
            return typeof value === "function" ? value.bind(target) : value;
        },
    });
    const rpc = new Proxy(publisher.rpc, {
        get(target, property) {
            if (property === "getMemberships") return getMemberships;
            const value = Reflect.get(target, property, target);
            return typeof value === "function" ? value.bind(target) : value;
        },
    });
    return new PreparationReads(reader, rpc);
}

export async function previewFee(
    runtime: OperationRuntime,
    store: WalletStore,
    history: PublicHistory | undefined,
    request:
        | { kind: "transfer"; options: TransferPreparation }
        | { kind: "shield"; options: ShieldPreparation }
): Promise<FeePreview> {
    // Read the backing store directly: the session's ordinary read wrapper can
    // repair a stale branch, which is a mutation and belongs to synchronization.
    const state = await store.readSnapshot(runtime.scope);
    const generation = (await history?.snapshot())?.generation;
    if (
        walletRequiresResync(state) ||
        (state.compactHistory && history?.source !== "compact") ||
        (generation !== undefined &&
            (state.publicHistoryGeneration ?? (state.observedThrough ? 1 : generation)) !==
                generation)
    )
        throw Error("wallet requires canonical resync");
    const preparation = new TransactionPreparation<FeePreview>({
        options: runtime.options,
        scope: runtime.scope,
        reader: runtime.reader,
        preparationReads: previewReads(runtime, state, history),
        readInventory: async () => state,
        complete: async (plan) => {
            const current = await (store.readSummary
                ? store.readSummary(runtime.scope)
                : store.readSnapshot(runtime.scope));
            if (
                walletRequiresResync(current) ||
                current.revision !== state.revision ||
                current.publicHistoryGeneration !== state.publicHistoryGeneration ||
                (await history?.snapshot())?.generation !== generation
            )
                throw Error("wallet changed during fee preview");
            return {
                gas: estimateOperationGas(plan),
                intent: exportBroadcasterIntent(plan),
                deadline: plan.deadline,
                ...(plan.capacity === undefined ? {} : { proofCapacity: plan.capacity }),
            };
        },
    });
    return request.kind === "transfer"
        ? preparation.prepareTransfer(request.options)
        : preparation.prepareShield(request.options);
}
