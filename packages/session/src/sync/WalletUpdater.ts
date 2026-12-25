import { indexSpends, pruneSpends } from "../history/spends";
import type { PublicHistory } from "../public-history/history";
import { inventoryChanges } from "./compact-inventory";
import type { PreparationCapture } from "./preparation-capture";
import { mergeCoverage } from "../public-history/coverage";
import { certifiedHistoryBatch, certifyHistoryBatch } from "../public-history/authentication";
import { historyPosition } from "../public-history/store";
import { NullifierCapability } from "@invisi-labs/primitives";
import type { CanonicalBlock, ProtocolDataProvider } from "@invisi-labs/protocol";
import type { Hex } from "@invisi-labs/protocol/contracts";
import {
    decryptCandidates,
    extractDiscoveryFacts,
    readProtocolLogs,
    verifyMembership,
} from "@invisi-labs/sdk/session-support";
import {
    CanonicalConflict,
    CreditMetadataMismatch,
    InventoryProcessor,
    type InventoryOptions,
} from "../inventory/inventory";
import { walletBalances, type StoredCredit, type StoredNote } from "../storage/state";
import { mergeReceiptRecords, mergeSpentObservation } from "./receipts";
import type { RefreshResult } from "./refresh";

/** Internal candidate references from Protocol RPC; never a claim of complete wallet history. */
export interface CandidatePage {
    context: { chainId: bigint; protocolAddress: Hex };
    block: CanonicalBlock;
    transactionHashes: readonly Hex[];
}
export interface ApplyPageOptions {
    inventoryOnly?: boolean;
    signal?: AbortSignal;
    /** Rebuild private inventory from supplied history after a reorg; preserves uncertain operations. */
    reset?: boolean;
    refreshState?: boolean;
    observationBlock?: import("@invisi-labs/protocol").CanonicalBlock;
    discoveryFrom?: bigint;
    recoveryBoundary?: bigint;
    discoveryBlock?: import("../storage/state").Checkpoint;
    creditOnly?: boolean;
    queueCreditReplay?: boolean;
    creditReplayBlock?: import("../storage/state").Checkpoint;
    creditReplayComplete?: boolean;
    creditReplayRevision?: number;
    historyGeneration?: number;
    compactHistory?: boolean;
    compactFinalized?: import("../storage/state").Checkpoint;
    compactIndexedHead?: import("../storage/state").Checkpoint;
    compactRebuildCheckpoint?: import("../storage/state").Checkpoint;
    beforeCommit?: () => Promise<void>;
}
const check: (value: unknown, message: string) => asserts value = (value, message) => {
    if (!value) throw new Error(message);
};
const position = (treeId: bigint, leafIndex: number) => `${treeId}:${leafIndex}`;
async function bounded<T, R>(items: readonly T[], work: (item: T) => Promise<R>): Promise<R[]> {
    let next = 0;
    const results: R[] = new Array(items.length);
    await Promise.all(
        Array.from({ length: Math.min(4, items.length) }, async () => {
            while (next < items.length) {
                const index = next++;
                results[index] = await work(items[index]!);
            }
        })
    );
    return results;
}

/** Authenticates indexed candidates before updating private wallet state. */
export class WalletUpdater extends InventoryProcessor {
    readonly #options: InventoryOptions & {
        history?: PublicHistory;
        protocolRpc: Pick<ProtocolDataProvider, "getMembership" | "getMemberships">;
        preparationCapture?: PreparationCapture;
    };

    constructor(
        options: InventoryOptions & {
            history?: PublicHistory;
            protocolRpc: Pick<ProtocolDataProvider, "getMembership" | "getMemberships">;
            preparationCapture?: PreparationCapture;
        }
    ) {
        super(options);
        this.#options = { ...options };
        check(
            options.viewing.ownerAddress === options.scope.ownerAddress,
            "viewing capability wallet mismatch"
        );
    }

    applyUpdates(batch: CandidatePage, options: ApplyPageOptions = {}): Promise<RefreshResult> {
        const copy = structuredClone(batch);
        const page = certifiedHistoryBatch(batch);
        if (page) certifyHistoryBatch(copy, page);
        return this.run(copy, { ...options });
    }

    private async run(batch: CandidatePage, options: ApplyPageOptions): Promise<RefreshResult> {
        const { reader, protocol, scope, store, viewing } = this.#options;
        const nullifier = NullifierCapability.fromIdentity(scope.ownerAddress);
        const { signal, reset } = options;
        signal?.throwIfAborted();
        const context = protocol.context;
        check(
            batch.context.chainId === context.chainId &&
                batch.context.protocolAddress.toLowerCase() ===
                    context.protocolAddress.toLowerCase(),
            "update deployment context mismatch"
        );
        check(
            batch.block.number >= protocol.deployment.protocol.fromBlock,
            "update precedes deployment"
        );
        const cachedPage = certifiedHistoryBatch(batch);
        if (!cachedPage) await protocol.validateDeployment(reader);
        const base = await store.readSnapshot(scope);
        if (options.creditReplayRevision !== undefined)
            check(
                (base.creditReplayRevision ?? 0) === options.creditReplayRevision,
                "Credit recovery changed; retry"
            );
        check(reset || !base.invalidated, "wallet state is invalidated; rebuild required");
        try {
            if (!reset) {
                for (const cursor of [base.observedThrough]) {
                    if (!cursor) continue;
                    const next = cachedPage?.headers[0];
                    const attached =
                        options.refreshState === false &&
                        options.compactHistory &&
                        next?.number === cursor.number + 1n &&
                        next.parentHash === cursor.hash;
                    if (!attached && (await reader.getBlock(cursor.number)).hash !== cursor.hash)
                        throw new CanonicalConflict("Canonical history changed after a reorg");
                    check(
                        !!cachedPage || cursor.number <= batch.block.number,
                        "update target precedes wallet checkpoint"
                    );
                }
            } else {
                delete base.spendIndex;
                base.notes = {};
                base.credits = {};
            }
            const block = await reader.getBlock(batch.block.number);
            check(
                block.hash === batch.block.hash && block.number === batch.block.number,
                "update target block is not canonical"
            );
            const observation = options.observationBlock ?? block;
            check(
                observation.number >= block.number,
                "spent observation precedes discovery target"
            );
            const receipts = [];
            for (const hash of cachedPage ? [] : new Set(batch.transactionHashes)) {
                signal?.throwIfAborted();
                check(/^0x[0-9a-fA-F]{64}$/.test(hash), "invalid candidate transaction hash");
                const receipt = await reader.getReceipt(hash);
                check(
                    receipt &&
                        receipt.status === "success" &&
                        receipt.transactionHash.toLowerCase() === hash.toLowerCase(),
                    "invalid or unsuccessful candidate receipt"
                );
                check(
                    receipt.block.number >= protocol.deployment.protocol.fromBlock &&
                        receipt.block.number <= block.number,
                    "candidate receipt outside update range"
                );
                if ((await reader.getBlock(receipt.block.number)).hash !== receipt.block.hash)
                    throw new CanonicalConflict("Candidate receipt disagrees with canonical chain");
                receipts.push(receipt);
            }
            const logs = cachedPage
                ? structuredClone(cachedPage.logs)
                : receipts.flatMap((receipt) => readProtocolLogs(receipt, context.protocolAddress));
            logs.sort((a, b) =>
                a.blockNumber! < b.blockNumber!
                    ? -1
                    : a.blockNumber! > b.blockNumber!
                      ? 1
                      : a.logIndex! - b.logIndex!
            );
            // Positions are reconstructed from insertion events. Compact source
            // metadata alone can never stand in for an authenticated membership.
            const leaves = new Map<string, bigint>();
            for (const event of logs) {
                if (event.eventName !== "CommitmentsInserted") continue;
                const { treeId, startLeafIndex } = event.args as {
                    treeId: bigint;
                    startLeafIndex: bigint;
                };
                const commitments = (event.args as Record<string, unknown>)["commitments"] as Hex[];
                for (const [i, commitment] of commitments.entries()) {
                    const key = position(treeId, Number(startLeafIndex) + i);
                    check(
                        !leaves.has(key) || leaves.get(key) === BigInt(commitment),
                        "conflicting canonical insertion"
                    );
                    leaves.set(key, BigInt(commitment));
                }
            }
            const getLeaf = (tree: bigint, index: number) => {
                const leaf = leaves.get(position(tree, index));
                check(leaf !== undefined, "missing canonical insertion");
                return leaf;
            };
            const decrypted = await decryptCandidates(logs, {
                context,
                viewing,

                confirmedThrough: block.number,
                ...(options.creditOnly ? { roles: ["owner", "spender"] as const } : {}),
            });
            const notes: StoredNote[] = decrypted.notes.map((record) => ({
                ...record,
                spent: "unknown",
            }));
            const incoming: StoredCredit[] = decrypted.credits.map((record) => ({
                ...record,
                spent: "unknown",
            }));
            const recovered = await this.recoverCredits(base, incoming, logs, { getLeaf });
            const creditsByKey = new Map(
                incoming.map((record) => [record.commitment + ":" + record.role, record])
            );
            for (const record of recovered)
                creditsByKey.set(record.commitment + ":" + record.role, record);
            const credits = [...creditsByKey.values()]
                .filter((record) => {
                    try {
                        this.checkSnapshotKeys(record);
                        return true;
                    } catch (error) {
                        if (error instanceof CreditMetadataMismatch) return false;
                        throw error;
                    }
                })
                .sort((a, b) =>
                    a.blockNumber < b.blockNumber
                        ? -1
                        : a.blockNumber > b.blockNumber
                          ? 1
                          : a.treeId < b.treeId
                            ? -1
                            : a.treeId > b.treeId
                              ? 1
                              : a.leafIndex - b.leafIndex
                );
            // Only public leaf references cross the provider boundary. Verify each
            // returned proof against its original position, including batched calls.
            const provider = this.#options.protocolRpc;
            const pending = [...notes, ...credits].filter(
                (record) =>
                    options.compactHistory ||
                    !cachedPage?.verifiedPositions.includes(
                        historyPosition(record.treeId, record.leafIndex, record.commitment)
                    )
            );
            const anchor = options.compactHistory ? observation : block;
            const width = options.compactHistory && provider.getMemberships ? 256 : 1;
            for (let start = 0; start < pending.length; start += width) {
                signal?.throwIfAborted();
                const group = pending.slice(start, start + width);
                const requests = group.map(({ treeId, leafIndex, commitment }) => ({
                    treeId,
                    leafIndex,
                    commitment,
                }));
                const proofs =
                    width > 1
                        ? await provider.getMemberships!(context, requests, anchor)
                        : [await provider.getMembership(context, requests[0]!, anchor)];
                check(proofs.length === group.length, "invalid membership batch length");
                for (const [i, record] of group.entries()) {
                    signal?.throwIfAborted();
                    const proof = proofs[i]!;
                    const tokenAddress =
                        "note" in record
                            ? record.note.tokenAddress
                            : record.state.note.tokenAddress;
                    await verifyMembership(
                        reader,
                        {
                            ...context,
                            tokenAddress: `0x${tokenAddress.toString(16).padStart(40, "0")}`,
                        },
                        anchor,
                        record,
                        proof
                    );
                    this.#options.preparationCapture?.rememberMembership(record, proof);
                }
            }
            const allNotes = {
                ...base.notes,
                ...Object.fromEntries(notes.map((record) => [record.commitment, record])),
            };
            const allCredits = {
                ...base.credits,
                ...Object.fromEntries(
                    credits.map((record) => [record.commitment + ":" + record.role, record])
                ),
            };
            const changes = inventoryChanges(base, cachedPage, options, observation);
            const observations: Array<{ kind: "notes" | "credits"; id: string; nullifier: Hex }> =
                [];
            const carried: Array<{ kind: "notes" | "credits"; id: string; spent: boolean }> = [];
            for (const kind of ["notes", "credits"] as const) {
                for (const [id, record] of Object.entries(
                    kind === "notes" ? allNotes : allCredits
                )) {
                    const old = base[kind][id];
                    const known =
                        changes &&
                        old &&
                        old.spent !== "unknown" &&
                        old.checkedThrough &&
                        old.checkedThrough.number === base.observedThrough?.number &&
                        old.checkedThrough.hash === base.observedThrough.hash;
                    const word =
                        known && !changes.size
                            ? undefined
                            : "state" in record
                              ? await this.creditNullifier(record.state)
                              : await nullifier.compute(
                                    scope.chainId,
                                    BigInt(scope.protocolAddress),
                                    record.commitment,
                                    record.note.nonce
                                );
                    if (known && (!word || !changes.has(word.toLowerCase()))) {
                        carried.push({ kind, id, spent: old.spent === "spent" });
                    } else if (word) observations.push({ kind, id, nullifier: word });
                }
            }
            const spentByNullifier = new Map<Hex, boolean>();
            if (options.refreshState !== false) {
                const unique = [...new Set(observations.map((item) => item.nullifier))];
                const chunks: Hex[][] = [];
                for (let offset = 0; offset < unique.length; offset += 256)
                    chunks.push(unique.slice(offset, offset + 256));
                // Each vector reader owns its four underlying RPC workers; chunks must not overlap.
                for (const words of chunks) {
                    signal?.throwIfAborted();
                    const values = await reader.isSpent(context, words, observation);
                    check(
                        values.length === words.length &&
                            values.every((value) => typeof value === "boolean"),
                        "invalid spent-state response"
                    );
                    words.forEach((word, index) => spentByNullifier.set(word, values[index]!));
                }
            }
            const spent = observations.map((item) => spentByNullifier.get(item.nullifier));
            const { deliveries, spends } = extractDiscoveryFacts(logs, context, block.number);
            const history = this.#options.history;
            if (
                history?.source === "compact" &&
                cachedPage &&
                !options.creditOnly &&
                options.refreshState !== false
            ) {
                const known: Record<string, Hex> = {};
                for (const item of observations)
                    if (item.kind === "notes" && spentByNullifier.get(item.nullifier))
                        known[item.nullifier] = allNotes[item.id]!.commitment;
                const next =
                    !reset && base.discoveryThrough
                        ? base.discoveryThrough.number + 1n
                        : protocol.deployment.protocol.fromBlock;
                await indexSpends(
                    base,
                    history,
                    spends,
                    known,
                    cachedPage.fromBlock > next,
                    signal
                );
            }
            signal?.throwIfAborted();
            if ((await reader.getBlock(block.number)).hash !== block.hash)
                throw new CanonicalConflict("Canonical block changed during update");
            const statuses = new Map<string, import("@invisi-labs/protocol").CreditGrantStatus>();
            check(
                options.refreshState === false ||
                    Object.keys(allCredits).length === 0 ||
                    typeof reader.getCreditStatus === "function",
                "Credit grant status reader required"
            );
            if (
                options.refreshState !== false &&
                reader.getCreditStatus &&
                (!changes || observations.some((item) => item.kind === "credits"))
            ) {
                const grants = new Map<
                    string,
                    { note: (typeof allCredits)[string]["state"]["note"]; ids: string[] }
                >();
                for (const [id, record] of Object.entries(allCredits)) {
                    const note = record.state.note;
                    const key = `${note.ownerWalletIdentity.toLowerCase()}:${note.tokenAddress}:${note.grantId}`;
                    const existing = grants.get(key);
                    if (existing) existing.ids.push(id);
                    else grants.set(key, { note, ids: [id] });
                }
                await bounded([...grants.values()], async ({ note, ids }) => {
                    signal?.throwIfAborted();
                    const status = await reader.getCreditStatus!(
                        context,
                        note.ownerWalletIdentity,
                        `0x${note.tokenAddress.toString(16).padStart(40, "0")}`,
                        note.grantId,
                        observation
                    );
                    check(
                        status === 0 || status === 1 || status === 2,
                        "invalid Credit grant status"
                    );
                    for (const id of ids) statuses.set(id, status);
                });
            }
            if ((await reader.getBlock(observation.number)).hash !== observation.hash)
                throw new CanonicalConflict("spent observation block changed");
            await options.beforeCommit?.();
            signal?.throwIfAborted();
            // Inventory-only omits prewarming's prior-observation fence. A private
            // anchor outside public coverage must still be canonical after live reads.
            const prior = base.observedThrough;
            if (
                options.inventoryOnly &&
                options.refreshState !== false &&
                !reset &&
                prior &&
                (prior.number !== observation.number || prior.hash !== observation.hash) &&
                (await reader.getBlock(prior.number)).hash !== prior.hash
            )
                throw new CanonicalConflict("Canonical private observation changed during refresh");
            await store.transaction(scope, (draft) => {
                signal?.throwIfAborted();
                check(draft.revision === base.revision, "wallet changed during update; retry");
                if (reset) {
                    const retained =
                        options.historyGeneration !== undefined &&
                        (draft.compactHistory ||
                            !!draft.compactIndexedHead ||
                            !!draft.compactFinalized) &&
                        !draft.invalidated;
                    this.reorgOperations(draft, retained);
                    delete draft.preparationSnapshot;
                    delete draft.spendIndex;
                    draft.notes = {};
                    draft.credits = {};
                    if (!retained || options.compactRebuildCheckpoint) delete draft.observedThrough;
                    delete draft.discoveryThrough;
                    delete draft.discoveryRanges;
                    delete draft.recoveryBoundary;
                    delete draft.creditReplayFrom;
                    delete draft.creditReplayThrough;
                    delete draft.creditReplayTarget;
                    draft.creditReplayRevision = (draft.creditReplayRevision ?? 0) + 1;
                    delete draft.invalidated;
                    delete draft.unresolvedDeliveries;
                }
                if (options.compactRebuildCheckpoint)
                    draft.compactRebuildCheckpoint = { ...options.compactRebuildCheckpoint };
                if (options.inventoryOnly || options.compactRebuildCheckpoint)
                    delete draft.preparationSnapshot;
                mergeReceiptRecords(draft, { notes, credits, checkpoint: block });
                if (!changes) {
                    if (
                        options.compactHistory &&
                        options.inventoryOnly &&
                        options.refreshState !== false &&
                        cachedPage
                    )
                        draft.compactAuditAt = observation.timestamp;
                    else delete draft.compactAuditAt;
                }
                for (const item of carried) {
                    const record = draft[item.kind][item.id];
                    if (record)
                        mergeSpentObservation(record, {
                            spent: item.spent ? "spent" : "unspent",
                            checkedThrough: { number: observation.number, hash: observation.hash },
                        });
                }
                if (options.refreshState !== false)
                    observations.forEach((item, index) => {
                        const record = draft[item.kind][item.id];
                        if (record) {
                            mergeSpentObservation(record, {
                                spent: spent[index] ? "spent" : "unspent",
                                checkedThrough: {
                                    number: observation.number,
                                    hash: observation.hash,
                                },
                            });
                        }
                    });
                for (const [id, status] of statuses)
                    if (
                        draft.credits[id] &&
                        (!draft.credits[id]!.checkedThrough ||
                            draft.credits[id]!.checkedThrough!.number <= observation.number)
                    ) {
                        draft.credits[id]!.grantStatus = status;
                        draft.credits[id]!.revoked = status === 2;
                    }
                const unresolved = draft.unresolvedDeliveries ?? {};
                const key = (c: (typeof deliveries)[number]) =>
                    `${c.transactionHash}:${c.treeId}:${c.leafIndex}:${c.role}`;
                for (const candidate of deliveries)
                    if (!options.creditOnly || candidate.role !== "funds")
                        delete unresolved[key(candidate)];
                for (const candidate of decrypted.unresolved ?? [])
                    unresolved[key(candidate)] = structuredClone(candidate);
                if (Object.keys(unresolved).length) draft.unresolvedDeliveries = unresolved;
                else delete draft.unresolvedDeliveries;
                if (options.historyGeneration !== undefined) {
                    draft.publicHistoryGeneration = options.historyGeneration;
                    if (options.compactHistory) draft.compactHistory = true;
                    else if (options.compactHistory === false) {
                        delete draft.compactHistory;
                        delete draft.spendIndex;
                        delete draft.compactRebuildCheckpoint;
                    }
                    const target = options.compactIndexedHead;
                    if (draft.compactHistory && target) {
                        if (draft.compactIndexedHead?.number === target.number)
                            check(
                                draft.compactIndexedHead.hash === target.hash,
                                "Compact index target changed"
                            );
                        if (
                            !draft.compactIndexedHead ||
                            target.number > draft.compactIndexedHead.number
                        )
                            draft.compactIndexedHead = { number: target.number, hash: target.hash };
                    }
                    const stable = options.compactFinalized;
                    if (
                        draft.compactHistory &&
                        stable &&
                        (!draft.compactFinalized || draft.compactFinalized.number < stable.number)
                    )
                        draft.compactFinalized = { number: stable.number, hash: stable.hash };
                }
                let replayChanged = false;
                if (options.queueCreditReplay) {
                    const fresh = credits.filter(
                        (record) => !base.credits[record.commitment + ":" + record.role]
                    );
                    for (const record of fresh)
                        if (
                            draft.creditReplayFrom === undefined ||
                            record.blockNumber < draft.creditReplayFrom ||
                            (draft.creditReplayThrough &&
                                record.blockNumber <= draft.creditReplayThrough.number)
                        ) {
                            draft.creditReplayFrom =
                                draft.creditReplayFrom === undefined ||
                                record.blockNumber < draft.creditReplayFrom
                                    ? record.blockNumber
                                    : draft.creditReplayFrom;
                            delete draft.creditReplayThrough;
                            replayChanged = true;
                        }
                }
                if (
                    draft.creditReplayFrom !== undefined &&
                    (options.discoveryFrom !== undefined || options.queueCreditReplay)
                ) {
                    const previousTarget =
                        draft.discoveryRanges?.at(-1)?.block ?? draft.discoveryThrough;
                    const discovered =
                        options.compactHistory && options.discoveryBlock
                            ? options.discoveryBlock
                            : block;
                    const required =
                        previousTarget && previousTarget.number > discovered.number
                            ? previousTarget
                            : { number: discovered.number, hash: discovered.hash };
                    if (
                        !draft.creditReplayTarget ||
                        draft.creditReplayTarget.number < required.number
                    ) {
                        draft.creditReplayTarget = { ...required };
                        replayChanged = true;
                    }
                }
                if (replayChanged)
                    draft.creditReplayRevision = (draft.creditReplayRevision ?? 0) + 1;
                if (options.creditReplayBlock)
                    draft.creditReplayThrough = { ...options.creditReplayBlock };
                if (
                    options.creditReplayComplete &&
                    options.creditReplayBlock &&
                    (!draft.creditReplayTarget ||
                        options.creditReplayBlock.number >= draft.creditReplayTarget.number)
                ) {
                    delete draft.creditReplayFrom;
                    delete draft.creditReplayThrough;
                    delete draft.creditReplayTarget;
                }
                if (options.recoveryBoundary !== undefined && draft.recoveryBoundary === undefined)
                    draft.recoveryBoundary = options.recoveryBoundary;
                if (options.discoveryFrom !== undefined) {
                    const checkpoint = options.discoveryBlock ?? {
                        number: block.number,
                        hash: block.hash,
                    };
                    const ranges =
                        draft.discoveryRanges ??
                        (draft.discoveryThrough
                            ? [
                                  {
                                      fromBlock: protocol.deployment.protocol.fromBlock,
                                      block: draft.discoveryThrough,
                                  },
                              ]
                            : []);
                    draft.discoveryRanges = mergeCoverage(ranges, {
                        fromBlock: options.discoveryFrom,
                        block: checkpoint,
                    });
                    const prefix = draft.discoveryRanges.find(
                        (range) => range.fromBlock === protocol.deployment.protocol.fromBlock
                    );
                    if (prefix) draft.discoveryThrough = { ...prefix.block };
                    else delete draft.discoveryThrough;
                }
                if (draft.compactHistory && base.spendIndex) {
                    draft.spendIndex = base.spendIndex;
                    pruneSpends(draft);
                }
                // Candidate-only ingestion cannot establish complete scan coverage.
                if (!draft.observedThrough || draft.observedThrough.number <= observation.number)
                    draft.observedThrough = { number: observation.number, hash: observation.hash };
            });
            return {
                block,
                notes: notes.length,
                credits: credits.length,
                balances: walletBalances(await store.readSnapshot(scope)),
            };
        } catch (error) {
            if (error instanceof CanonicalConflict) await this.invalidate();
            throw error;
        }
    }
}
