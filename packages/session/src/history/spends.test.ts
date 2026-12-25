import { expect, it, vi } from "vitest";
import { NullifierCapability } from "@invisi-labs/primitives";
import type { Hex } from "@invisi-labs/protocol/contracts";
import type { CanonicalReceipt } from "@invisi-labs/protocol";
import { extractDiscoveryFacts } from "@invisi-labs/sdk/session-support";
import { canonicalBlock, fixture } from "../../../../test-support/operation-fixture";
import { noteLogs, encodeNoteLogs } from "../../../../test-support/note-event-fixtures";
import { testOutput } from "../../../../test-support/test-output";
import { sessionOptions } from "../../../../test-support/session-options";
import { certifyHistoryBatch } from "../public-history/authentication";
import { WalletUpdater } from "../sync/WalletUpdater";
import {
    MemoryAtomicRecords,
    PublicHistory,
    PublicHistoryStore,
    EncryptedWalletCodec,
    TransactionalWalletStore,
    WalletSession,
} from "../index";
import { indexSpends, projectSpends, spentInputs } from "./spends";
import { recoverCompactWallet } from "../public-history/rewind";

const tx = canonicalBlock(100n).hash;
const feeRecipient = "0x3333333333333333333333333333333333333333";
const block = canonicalBlock(13n);

async function scenario(trusted = true) {
    const h = await fixture();
    const token = h.context.tokenAddress;
    const input = await testOutput(h, { to: h.wallet.getAddress(), amount: 100n, nonce: 123n });
    expect(input.commitment).toEqual(h.leaf);
    const change = await testOutput(h, { to: h.wallet.getAddress(), amount: 57n, nonce: 321n });
    await h.tree.insert(BigInt(change.commitment));
    const nf = await NullifierCapability.fromIdentity(h.scope.ownerAddress).compute(
        h.scope.chainId,
        BigInt(h.scope.protocolAddress),
        h.leaf,
        h.note.nonce
    );
    const funding = noteLogs(
        h.context,
        {
            token,
            commitments: [input.commitment],
            deliveries: [input.preparedOutput.delivery],
            deposit: 100n,
        },
        {
            blockNumber: 12n,
            blockHash: canonicalBlock(12n).hash,
            transactionHash: canonicalBlock(99n).hash,
        }
    );
    const payment = noteLogs(
        h.context,
        {
            token,
            kind: 1,
            start: 1,
            commitments: [change.commitment],
            deliveries: [change.preparedOutput.delivery],
            deposit: 0n,
            params: {
                sources: [{ treeId: 1n, merkleRoot: canonicalBlock(41n).hash }],
                nullifiers: [nf],
                feeRecipient,
                feeAmount: 1n,
                withdrawalAddress: feeRecipient,
                withdrawalAmount: 42n,
            },
        },
        { blockNumber: 13n, blockHash: block.hash, transactionHash: tx }
    );
    const records = new MemoryAtomicRecords();
    const open = async () =>
        new TransactionalWalletStore(
            records,
            await EncryptedWalletCodec.fromBytes(new Uint8Array(32).fill(77)),
            { persistent: true, recentRecords: 0 }
        );
    const store = await open();
    const receipt = vi.fn(async (): Promise<CanonicalReceipt> => ({
        block,
        transactionHash: tx,
        status: "success",
        logs: encodeNoteLogs(payment) as CanonicalReceipt["logs"],
    }));
    const reader = {
        ...h.reader,
        trustsCompactEvents: () => trusted,
        getBlock: async (height: bigint) => canonicalBlock(height),
        getReceipt: receipt,
        isSpent: async (_context: unknown, words: readonly Hex[]) =>
            words.map((word) => word === nf),
    };
    const getMemberships = vi.fn(
        async (
            context: typeof h.protocol.context,
            requests: readonly { treeId: bigint; leafIndex: number; commitment: Hex }[]
        ) =>
            Promise.all(
                requests.map(async (input) => ({
                    ...(await h.membership.getMembership(context, input, block)),
                    block,
                }))
            )
    );
    const scanEvents = vi.fn(async function* (_context: unknown, range: { fromBlock: bigint }) {
        yield {
            covered: { from: range.fromBlock, through: 13n, endHash: block.hash },
            blocks: [
                {
                    height: block.number,
                    hash: block.hash,
                    timestamp: block.timestamp,
                    parentHash: block.parentHash,
                    transactions: [
                        {
                            txHash: tx,
                            changes: payment.map((log) => ({
                                emitter: log.address,
                                name: log.eventName,
                                args: log.args,
                                logIndex: log.logIndex,
                            })),
                        },
                    ],
                },
            ],
        };
    });
    const protocolRpc = { ...h.membership, getMemberships, scanEvents };
    const history = new PublicHistory({
        store: new PublicHistoryStore(new MemoryAtomicRecords(), { persistent: false }),
        source: "compact",
        protocol: h.protocol,
        reader,
        protocolRpc,
    });
    const session = async () =>
        new WalletSession(
            sessionOptions({
                ...h.options,
                store: await open(),
                publicHistory: history,
                chainReader: reader,
                protocolRpc,
            })
        );
    const updater = new WalletUpdater({
        protocol: h.protocol,
        store,
        reader,
        protocolRpc,
        history,
        scope: h.scope,
        viewing: h.wallet.getViewer(),
    });
    const scan = (logs: typeof payment, from: bigint, through: bigint) => {
        const batch = { context: h.context, block, transactionHashes: [] };
        const end = canonicalBlock(through);
        certifyHistoryBatch(batch, {
            fromBlock: from,
            block: end,
            headers: [end],
            logs,
            verifiedPositions: [],
            receipts: [],
        });
        return updater.applyUpdates(batch, {
            historyGeneration: 1,
            compactHistory: true,
            discoveryFrom: from,
            discoveryBlock: { number: through, hash: end.hash },
        });
    };
    return {
        ...h,
        store,
        token,
        payment,
        funding,
        change,
        nf,
        receipt,
        history,
        scanEvents,
        session,
        scan,
        getMemberships,
    };
}

it.each(["forward", "backward"])(
    "recovers %s across encrypted archive pages and restarts",
    async (order) => {
        const h = await scenario();
        if (order === "forward") {
            await h.scan(h.funding, 0n, 12n);
            expect((await h.store.readSnapshot(h.scope)).notes[h.leaf]).toBeUndefined();
            await h.scan(h.payment, 13n, 13n);
        } else {
            await h.scan(h.payment, 13n, 13n);
            expect((await (await h.session()).getRecoveredSpends()).recoveredSpends).toEqual([]);
            await h.scan(h.funding, 0n, 12n);
        }
        await h.scan(h.payment, 13n, 13n);
        const session = await h.session();
        const view = await session.getHistory();
        expect(view.outgoing).toEqual([]);
        expect(view.recoveredSpends).toEqual([
            {
                transactionHash: tx,
                tokenAddress: h.token,
                block: { number: 13n, hash: block.hash },
                debited: 100n,
                returned: 57n,
                ownedOutputs: [h.change.commitment],
                amounts: {
                    payment: 42n,
                    fee: 1n,
                    funding: 0n,
                    feeRecipients: [feeRecipient],
                    withdrawals: [{ recipient: feeRecipient, amount: 42n }],
                    inputs: [{ commitment: h.leaf, amount: 100n }],
                },
            },
        ]);
        expect(view.repairFrom).toBeUndefined();
        expect(
            (await session.getRecoveredSpends({ tokenAddress: feeRecipient })).recoveredSpends
        ).toEqual([]);
        expect((await session.balance(h.token)).availableKnown).toEqual(57n);
        expect(await session.recoverSpendHistory()).toBeUndefined();
        expect(h.scanEvents).not.toHaveBeenCalled();
        expect(h.receipt).not.toHaveBeenCalled();
        expect((await h.store.readSnapshot(h.scope)).operations).toEqual({});
        await h.store.transaction(h.scope, (draft) => {
            draft.compactFinalized = { number: 12n, hash: canonicalBlock(12n).hash };
        });
        await recoverCompactWallet(
            h.history,
            h.store,
            h.scope,
            await h.store.readSnapshot(h.scope),
            await h.history.snapshot(),
            new Map([[13n, canonicalBlock(99n).hash]])
        );
        expect((await session.getRecoveredSpends()).recoveredSpends).toEqual([]);
        const rewound = await h.store.readSnapshot(h.scope);
        expect(rewound.spendIndex?.entries).toEqual({});
        expect(rewound.notes[h.change.commitment]).toBeUndefined();
        expect(rewound.notes[h.leaf]?.spent).toBe("unknown");
    }
);

it("repairs missing and legacy terms once, checks receipts and leaves inventory and coverage untouched", async () => {
    const h = await scenario(false);
    await h.scan([...h.funding, ...h.payment], 0n, 13n);
    expect(h.getMemberships).toHaveBeenCalledTimes(1);
    expect(h.getMemberships.mock.calls[0]![1]).toHaveLength(2);
    expect(h.getMemberships.mock.calls[0]![1][0]).not.toHaveProperty("note");
    expect(h.receipt).toHaveBeenCalledTimes(1);
    const session = await h.session();
    const before = await session.getHistory();
    await h.store.transaction(h.scope, (draft) => {
        delete draft.spendIndex;
    });
    expect((await session.getRecoveredSpends()).repairFrom).toEqual(12n);
    await expect(session.recoverSpendHistory({ signal: AbortSignal.abort() })).rejects.toThrow();
    expect(h.scanEvents).not.toHaveBeenCalled();
    await session.recoverSpendHistory();
    await session.recoverSpendHistory();
    expect(h.scanEvents).toHaveBeenCalledTimes(1);
    expect(h.receipt).toHaveBeenCalledTimes(2);
    expect(await session.getHistory()).toEqual({ ...before, revision: before.revision + 2 });
    await h.store.transaction(h.scope, (draft) => {
        delete Object.values(draft.spendIndex!.entries)[0]!.terms;
    });
    const partial = await session.getRecoveredSpends();
    expect(partial.repairFrom).toEqual(13n);
    expect(partial.recoveredSpends[0]?.amounts).toBeUndefined();
    await session.recoverSpendHistory();
    expect((await session.getRecoveredSpends()).recoveredSpends).toEqual(before.recoveredSpends);
});

it("reports only supported amounts and never charges another aggregate participant", async () => {
    const h = await scenario();
    await h.scan([...h.funding, ...h.payment], 0n, 13n);
    const state = await h.store.readSnapshot(h.scope);
    state.notes[h.leaf] = {
        ...(await h.options.store.readSnapshot(h.scope)).notes[h.leaf]!,
        spent: "spent",
        transactionHash: tx,
    };
    const inputs = await spentInputs(state);
    const op = Object.values(state.spendIndex!.entries)[0]!;
    const unrelated = extractDiscoveryFacts(
        noteLogs(
            h.context,
            {
                token: h.token,
                kind: 1,
                commitments: [],
                deliveries: [],
                deposit: 0n,
                params: {
                    sources: [{ treeId: 2n, merkleRoot: block.hash }],
                    nullifiers: [canonicalBlock(98n).hash],
                    feeAmount: 90n,
                    feeRecipient,
                    withdrawalAddress: feeRecipient,
                    withdrawalAmount: 800n,
                },
            },
            { blockNumber: 13n, blockHash: block.hash, transactionHash: tx }
        ),
        h.context,
        13n
    ).spends;
    await indexSpends(state, h.history, unrelated, {}, true);
    const project = () => projectSpends(state, inputs).recoveredSpends[0]!;
    expect(project().amounts?.fee).toBe(1n);
    op.terms!.deposit = { payer: h.scope.ownerAddress.toLowerCase() as Hex, amount: 8n };
    expect(project().amounts?.payment).toBe(50n);
    op.terms!.deposit.payer = feeRecipient;
    expect(project().amounts).toBeUndefined();
    delete op.terms!.deposit;
    op.inputs.push(canonicalBlock(97n).hash);
    expect(project().amounts).toBeUndefined();
    op.inputs.pop();
    expect(
        projectSpends(state, inputs, undefined, new Set([h.change.commitment])).recoveredSpends[0]
            ?.amounts
    ).toBeUndefined();
    op.terms!.fee = 200n;
    expect(project().amounts).toBeUndefined();
    delete state.spendIndex;
    state.operations.confirmed = {
        id: "confirmed",
        inputs: [h.leaf],
        transactionHash: tx,
        status: "confirmed",
        confirmedAt: { number: 14n, hash: canonicalBlock(14n).hash },
    };
    expect(projectSpends(state, inputs).repairFrom).toBeUndefined();
    state.discoveryThrough = { number: 14n, hash: canonicalBlock(14n).hash };
    expect(projectSpends(state, inputs).repairFrom).toBe(12n);
});

it("advances past empty repair pages without moving discovery, then resumes at the spending block", async () => {
    const h = await scenario();
    await h.scan([...h.funding, ...h.payment], 0n, 13n);
    await h.store.transaction(h.scope, (draft) => {
        delete draft.spendIndex;
    });
    const before = await h.store.readSnapshot(h.scope);
    h.scanEvents.mockImplementationOnce(async function* () {
        yield {
            covered: { from: 12n, through: 12n, endHash: canonicalBlock(12n).hash },
            blocks: [],
        };
    });
    const session = await h.session();
    expect(await session.recoverSpendHistory()).toBe(13n);
    expect((await session.getRecoveredSpends()).recoveredSpends).toEqual([]);
    expect((await h.store.readSnapshot(h.scope)).discoveryThrough).toEqual(before.discoveryThrough);
    expect(await session.recoverSpendHistory({ fromBlock: 13n })).toBeUndefined();
    expect(h.scanEvents.mock.calls.map(([, range]) => range.fromBlock)).toEqual([12n, 13n]);
    expect((await session.getRecoveredSpends()).recoveredSpends[0]?.amounts?.payment).toBe(42n);
});

it("rejects an independent receipt mismatch and a truncated proof batch before committing discovery", async () => {
    const h = await scenario(false);
    const logs = [...h.funding, ...h.payment];
    h.getMemberships.mockResolvedValueOnce([]);
    await expect(h.scan(logs, 0n, 13n)).rejects.toThrow(/membership batch/);
    h.receipt.mockResolvedValueOnce({ transactionHash: tx, status: "success", block, logs: [] });
    await expect(h.scan(logs, 0n, 13n)).rejects.toThrow(/canonical receipt/);
    expect((await h.store.readSnapshot(h.scope)).revision).toBe(0);
});

it("keeps a private withdrawal with no outputs and groups only matching inputs of one token", async () => {
    const h = await scenario();
    const other = canonicalBlock(97n).hash;
    const withdraw = noteLogs(
        h.context,
        {
            token: h.token,
            kind: 1,
            commitments: [],
            deliveries: [],
            deposit: 0n,
            params: {
                sources: [{ treeId: 1n, merkleRoot: block.hash }],
                nullifiers: [other],
                feeAmount: 2n,
                feeRecipient,
                withdrawalAddress: feeRecipient,
                withdrawalAmount: 8n,
            },
        },
        { blockNumber: 13n, blockHash: block.hash, transactionHash: tx, logIndex: 20 }
    );
    const logs = [...h.payment, ...withdraw];
    const facts = extractDiscoveryFacts(
        [
            ...logs,
            {
                ...withdraw[0]!,
                eventName: "TransactAggregated",
                logIndex: 30,
                args: {
                    operationIds: [h.payment[0]!.args.operationId, withdraw[0]!.args.operationId],
                },
            },
        ],
        h.context,
        13n
    ).spends;
    expect(facts[1]?.outputs).toEqual([]);
    await h.scan([...h.funding, ...h.payment], 0n, 13n);
    const state = await h.store.readSnapshot(h.scope);
    const input = (await h.options.store.readSnapshot(h.scope)).notes[h.leaf]!;
    const next = {
        ...input,
        commitment: canonicalBlock(107n).hash,
        note: { ...input.note, amount: 10n },
    };
    await indexSpends(state, h.history, facts, { [other]: next.commitment }, false);
    const view = projectSpends(
        state,
        new Map([
            [h.nf, input],
            [other, next],
        ])
    );
    expect(view.recoveredSpends).toHaveLength(1);
    expect(view.recoveredSpends[0]).toMatchObject({
        debited: 110n,
        returned: 57n,
        amounts: {
            payment: 50n,
            fee: 3n,
            feeRecipients: [feeRecipient],
            withdrawals: [{ amount: 42n }, { amount: 8n }],
        },
    });
});

it.each([0, 1] as const)(
    "recovers public funding kind %i across rescans, distinguishes shields from change and deduplicates pending relay submissions",
    async (kind) => {
        const h = await scenario();
        const deposit = kind === 0 ? 58n : 100n;
        const logs = noteLogs(
            h.context,
            {
                token: h.token,
                kind,
                start: 1,
                payer: h.scope.ownerAddress,
                deposit,
                commitments: [h.change.commitment],
                deliveries: [h.change.preparedOutput.delivery],
                params: { feeAmount: 1n, feeRecipient },
            },
            { blockNumber: 13n, blockHash: block.hash, transactionHash: tx }
        );
        await h.scan([...h.funding, ...logs], 0n, 13n);
        await h.scan(logs, 13n, 13n);
        const session = await h.session();
        const view = await session.getRecoveredSpends();
        expect(view.recoveredSpends).toHaveLength(1);
        expect(view.recoveredSpends[0]).toMatchObject({
            transactionHash: tx,
            tokenAddress: h.token,
            debited: 0n,
            returned: kind === 0 ? 0n : 57n,
            ownedOutputs: kind === 0 ? [] : [h.change.commitment],
            amounts: { payment: kind === 0 ? 57n : 42n, fee: 1n, funding: deposit, inputs: [] },
        });
        expect((await session.balance(h.token)).availableKnown).toEqual(57n);
        const state = await h.store.readSnapshot(h.scope);
        const output = { commitment: h.change.commitment };
        state.operations.pending = {
            id: "pending",
            status: "ready",
            inputs: [],
            payload: {
                broadcasterAttempted: true,
                broadcasterRequest: {},
                plan: { context: h.context, outputs: [output] },
            },
        };
        expect(projectSpends(state, new Map()).recoveredSpends).toEqual([]);
        output.commitment = canonicalBlock(8n).hash;
        expect(projectSpends(state, new Map()).recoveredSpends).toHaveLength(1);
        state.invalidated = "reorg";
        expect(projectSpends(state, new Map()).recoveredSpends).toEqual([]);
    }
);

it("requires independent receipt evidence for a public deposit and ignores another payer", async () => {
    const h = await scenario(false);
    const state = await h.store.readSnapshot(h.scope);
    const facts = (payer: Hex) =>
        extractDiscoveryFacts(
            noteLogs(
                h.context,
                {
                    token: h.token,
                    kind: 1,
                    payer,
                    deposit: 100n,
                    commitments: [h.change.commitment],
                    deliveries: [h.change.preparedOutput.delivery],
                },
                { blockNumber: 13n, blockHash: block.hash, transactionHash: tx }
            ),
            h.context,
            13n
        ).spends;
    await expect(indexSpends(state, h.history, facts(feeRecipient), {}, true)).resolves.toBe(false);
    expect(h.receipt).not.toHaveBeenCalled();
    await expect(
        indexSpends(state, h.history, facts(h.scope.ownerAddress), {}, false)
    ).rejects.toThrow(/disagrees/);
    expect(state.spendIndex).toBeUndefined();
});
