import { NullifierCapability } from "@invisi-labs/primitives";
import type { Hex } from "@invisi-labs/protocol/contracts";
import { extractDiscoveryFacts, readProtocolLogs } from "@invisi-labs/sdk/session-support";
import type { SavedOperation } from "@invisi-labs/sdk/session-support";
import type { PublicHistory } from "../public-history/history";
import {
    walletRequiresResync,
    type Checkpoint,
    type StoredNote,
    type WalletState,
} from "../storage/state";

type Fact = ReturnType<typeof extractDiscoveryFacts>["spends"][number];
type Spend = Omit<Fact, "terms"> & { terms?: Fact["terms"] };

/** Private display index. Spent notes may be archived before their consuming page arrives. */
export interface SpendIndex {
    knownSpent: Record<string, Hex>;
    entries: Record<string, Spend>;
}

export interface SpendAmounts {
    /** Total leaving this wallet after change and fees, including public withdrawals. */
    payment: bigint;
    funding: bigint;
    fee: bigint;
    feeRecipients: Hex[];
    withdrawals: { recipient: Hex; amount: bigint }[];
    inputs: { commitment: Hex; amount: bigint }[];
}

export interface RecoveredSpend {
    transactionHash: Hex;
    block: Checkpoint;
    tokenAddress: Hex;
    debited: bigint;
    returned: bigint;
    /** Missing if any relevant operation has incomplete or inconsistent evidence. */
    amounts?: SpendAmounts;
    /** Authenticated wallet outputs of matched operations only, including spent change. */
    ownedOutputs: Hex[];
}

export interface SpendHistory {
    revision: number;
    recoveredSpends: RecoveredSpend[];
    repairFrom?: bigint;
}

function fundedByWallet(op: Spend, state: WalletState) {
    return op.terms?.deposit?.payer === state.scope.ownerAddress.toLowerCase();
}

function sameSpend(a: Spend, b: Spend) {
    return (
        a.transactionHash === b.transactionHash &&
        a.blockHash === b.blockHash &&
        a.blockNumber === b.blockNumber &&
        a.tokenAddress === b.tokenAddress &&
        a.operationId === b.operationId &&
        a.inputs.join() === b.inputs.join() &&
        a.outputs.join() === b.outputs.join() &&
        (!a.terms ||
            (a.terms.fee === b.terms?.fee &&
                a.terms.feeRecipient === b.terms.feeRecipient &&
                a.terms.publicTransfer === b.terms.publicTransfer &&
                a.terms.deposit?.payer === b.terms.deposit?.payer &&
                a.terms.deposit?.amount === b.terms.deposit?.amount &&
                a.terms.withdrawal?.recipient === b.terms.withdrawal?.recipient &&
                a.terms.withdrawal?.amount === b.terms.withdrawal?.amount))
    );
}

/** Run after canonical checks and spent reads, before committing the same revision.
 * Independent sources must corroborate locally relevant compact operations.
 * Only trusted sources may leave bounded hints across reverse discovery gaps. */
export async function indexSpends(
    state: WalletState,
    history: PublicHistory,
    facts: Fact[],
    known: Record<string, Hex>,
    reverseGap: boolean,
    signal?: AbortSignal
) {
    const { reader, protocol, protocolRpc } = history.options;
    const trusted =
        "trustsCompactEvents" in reader &&
        typeof reader.trustsCompactEvents === "function" &&
        reader.trustsCompactEvents(protocolRpc);
    const index = state.spendIndex ?? { knownSpent: {}, entries: {} };
    let changed = false;
    for (const [id, commitment] of Object.entries(known)) {
        const old = index.knownSpent[id];
        if (old && old !== commitment) throw Error("conflicting spent input");
        index.knownSpent[id] = commitment;
        if (!old) changed = true;
    }
    const receipts = new Map<Hex, Fact[]>();
    let count = Object.keys(index.entries).length;
    for (const fact of facts) {
        signal?.throwIfAborted();
        const owned = fundedByWallet(fact, state) || fact.inputs.some((id) => index.knownSpent[id]);
        if (!owned && (!fact.inputs.length || !trusted || !reverseGap || count >= 4096)) continue;
        const old = index.entries[fact.operationId];
        if (old && !sameSpend(old, fact)) throw Error("conflicting compact spend history");
        if (old?.terms) continue;
        if (!trusted) {
            const hash = fact.transactionHash;
            let confirmed = receipts.get(hash);
            if (!confirmed) {
                const receipt = await reader.getReceipt(hash);
                if (
                    !receipt ||
                    receipt.transactionHash.toLowerCase() !== hash ||
                    receipt.block.hash.toLowerCase() !== fact.blockHash ||
                    receipt.block.number !== fact.blockNumber
                )
                    throw Error("missing canonical spend receipt");
                confirmed = extractDiscoveryFacts(
                    readProtocolLogs(receipt, protocol.context.protocolAddress),
                    protocol.context,
                    fact.blockNumber
                ).spends;
                receipts.set(hash, confirmed);
            }
            if (!confirmed.some((entry) => sameSpend(entry, fact)))
                throw Error("compact spend disagrees with canonical receipt");
        }
        changed = true;
        if (!old) count++;
        index.entries[fact.operationId] = fact;
    }
    if (changed) state.spendIndex = index;
    return changed;
}

export function pruneSpends(state: WalletState) {
    const index = state.spendIndex,
        through = state.discoveryThrough?.number;
    if (!index || through === undefined) return;
    for (const [id, op] of Object.entries(index.entries))
        if (
            op.blockNumber <= through &&
            !fundedByWallet(op, state) &&
            !op.inputs.some((nf) => index.knownSpent[nf])
        )
            delete index.entries[id];
}

export function rewindSpends(state: WalletState, from: bigint) {
    const index = state.spendIndex;
    if (!index) return;
    // Stable archived notes may never return to the active set. Keep their
    // associations only when the consuming operation also survived the fork.
    const retained: Record<string, Hex> = {};
    for (const [id, op] of Object.entries(index.entries)) {
        if (op.blockNumber >= from) {
            delete index.entries[id];
            continue;
        }
        for (const nf of op.inputs) {
            const commitment = index.knownSpent[nf];
            if (commitment) retained[nf] = commitment;
        }
    }
    index.knownSpent = retained;
}

/** Resolve archived inputs on older stores too. No nullifier is returned by the history API. */
export async function spentInputs(state: WalletState, signal?: AbortSignal) {
    const inputs = new Map<Hex, StoredNote>();
    if (!state.compactHistory || !state.observedThrough || walletRequiresResync(state))
        return inputs;
    const { ownerAddress, chainId, protocolAddress } = state.scope;
    const capability = NullifierCapability.fromIdentity(ownerAddress);
    const cached = new Map(
        Object.entries(state.spendIndex?.knownSpent ?? {}).map(([nf, id]) => [id, nf as Hex])
    );
    for (const note of Object.values(state.notes)) {
        signal?.throwIfAborted();
        if (note.spent !== "spent") continue;
        const nf =
            cached.get(note.commitment) ??
            (await capability.compute(
                chainId,
                BigInt(protocolAddress),
                note.commitment,
                note.note.nonce
            ));
        if (inputs.has(nf)) throw Error("duplicate spent nullifier");
        inputs.set(nf, note);
    }
    return inputs;
}

function addAmounts(
    amounts: SpendAmounts,
    op: Spend,
    matched: StoredNote[],
    returned: bigint,
    owner: Hex
) {
    const terms = op.terms;
    if (
        !terms ||
        matched.length !== op.inputs.length ||
        (terms.deposit && terms.deposit.payer !== owner.toLowerCase())
    )
        return false;
    const funding = terms.deposit?.amount ?? 0n;
    const debited = matched.reduce((sum, n) => sum + n.note.amount, 0n);
    const payment = debited + funding - returned - terms.fee;
    if (payment < (terms.withdrawal?.amount ?? 0n)) return false;
    for (const note of matched)
        amounts.inputs.push({ commitment: note.commitment, amount: note.note.amount });
    if (terms.withdrawal) amounts.withdrawals.push(terms.withdrawal);
    if (terms.fee && !amounts.feeRecipients.includes(terms.feeRecipient))
        amounts.feeRecipients.push(terms.feeRecipient);
    amounts.fee += terms.fee;
    amounts.funding += funding;
    amounts.payment += payment;
    return true;
}

export function projectSpends(
    state: WalletState,
    inputs: Map<Hex, StoredNote>,
    tokenAddress?: Hex,
    uncertain = new Set<string>()
): SpendHistory {
    const token = tokenAddress?.toLowerCase();
    const rows = new Map<string, RecoveredSpend>();
    const pending = new Set<string>();
    const submitted = new Set<string>();
    for (const entry of Object.values(state.operations)) {
        const saved = entry.payload as SavedOperation | undefined;
        if (entry.transactionHash || !saved?.broadcasterAttempted || !saved.broadcasterRequest)
            continue;
        for (const output of saved.plan.outputs)
            pending.add(
                saved.plan.context.tokenAddress.toLowerCase() +
                    ":" +
                    output.commitment.toLowerCase()
            );
    }
    const used = new Set<Hex>();
    const end = state.discoveryThrough?.number;
    let repairFrom: bigint | undefined;
    const repair = (n: bigint) => {
        if (end !== undefined && n <= end && (repairFrom === undefined || n < repairFrom))
            repairFrom = n;
    };
    for (const candidate of Object.values(state.unresolvedDeliveries ?? {}))
        if (candidate.role === "funds") uncertain.add(candidate.commitment);
    for (const op of Object.values(state.spendIndex?.entries ?? {})) {
        if (token && op.tokenAddress !== token) continue;
        const matched: StoredNote[] = [];
        for (const nf of op.inputs) {
            const input = inputs.get(nf);
            if (!input) continue;
            if (used.has(nf) || BigInt(op.tokenAddress) !== input.note.tokenAddress)
                throw Error("inconsistent recovered spend");
            used.add(nf);
            matched.push(input);
        }
        // Public deposits are authenticated by payer, never by the outer gas sender.
        if (
            !matched.length &&
            (op.inputs.length ||
                !fundedByWallet(op, state) ||
                !state.compactHistory ||
                !state.observedThrough ||
                walletRequiresResync(state))
        )
            continue;
        const key = op.transactionHash + ":" + op.tokenAddress;
        if (pending.size && op.outputs.some((id) => pending.has(op.tokenAddress + ":" + id)))
            submitted.add(key);
        let row = rows.get(key);
        if (!row) {
            row = {
                transactionHash: op.transactionHash,
                tokenAddress: op.tokenAddress,
                block: { number: op.blockNumber, hash: op.blockHash },
                debited: 0n,
                returned: 0n,
                ownedOutputs: [],
                amounts: {
                    payment: 0n,
                    fee: 0n,
                    funding: 0n,
                    feeRecipients: [],
                    withdrawals: [],
                    inputs: [],
                },
            };
            rows.set(key, row);
        }
        if (op.blockHash !== row.block.hash || op.blockNumber !== row.block.number)
            throw Error("inconsistent recovered block");
        for (const note of matched) row.debited += note.note.amount;
        let returned = 0n;
        // A shield to self credits the wallet. Only transfers can return change.
        const mayHaveChange = op.inputs.length > 0 || op.terms?.publicTransfer;
        for (const id of mayHaveChange ? op.outputs : []) {
            const note = state.notes[id];
            if (uncertain.has(id)) delete row.amounts;
            if (!note) continue;
            if (
                note.blockNumber !== op.blockNumber ||
                note.blockHash.toLowerCase() !== op.blockHash ||
                note.transactionHash?.toLowerCase() !== op.transactionHash ||
                note.note.tokenAddress !== BigInt(op.tokenAddress) ||
                row.ownedOutputs.includes(id)
            ) {
                delete row.amounts;
                continue;
            }
            returned += note.note.amount;
            row.ownedOutputs.push(id);
        }
        row.returned += returned;
        if (!op.terms) repair(op.blockNumber);
        if (
            row.amounts &&
            !addAmounts(row.amounts, op, matched, returned, state.scope.ownerAddress)
        )
            delete row.amounts;
    }
    // A receipt can be confirmed ahead of discovery. Replaying to the old cursor
    // cannot find it. Wait until the spending block has actually been scanned.
    const awaiting = new Set(
        Object.values(state.operations)
            .filter(
                (op) =>
                    op.status === "confirmed" &&
                    op.transactionHash &&
                    op.confirmedAt &&
                    end !== undefined &&
                    op.confirmedAt.number > end
            )
            .flatMap((op) => op.inputs)
    );
    for (const [nf, input] of inputs) {
        if (
            !used.has(nf) &&
            !awaiting.has(input.commitment) &&
            input.transactionHash &&
            input.origin !== "membership-import" &&
            (!token || BigInt(token) === input.note.tokenAddress)
        )
            repair(input.blockNumber);
    }
    for (const [key, row] of rows) {
        if (submitted.has(key) || (!row.debited && !row.amounts)) rows.delete(key);
    }
    const recoveredSpends = [...rows.values()].sort((a, b) =>
        a.block.number === b.block.number
            ? a.transactionHash.localeCompare(b.transactionHash) ||
              a.tokenAddress.localeCompare(b.tokenAddress)
            : a.block.number > b.block.number
              ? -1
              : 1
    );
    return {
        revision: state.revision,
        recoveredSpends,
        ...(repairFrom !== undefined ? { repairFrom } : {}),
    };
}
