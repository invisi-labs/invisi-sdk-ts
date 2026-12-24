import { noteLogs, encodeNoteLogs } from "../../../../test-support/note-event-fixtures";
import { TestWallet } from "../../../../test-support/test-wallet";
import {
    testDecryptor,
    applyRefresh,
    refreshSession,
} from "../../../../test-support/native-wallet";
import {
    Wallet,
    ReceivingAddress,
    ViewingCapability,
    applyCreditDrawUsage,
    computeNoteIdentity,
    computeNoteCommitment,
    creditV1,
    encryptCreditState,
} from "@invisi-labs/primitives";
import { Protocol, ProtocolRpcClient, ProtocolRpcError } from "@invisi-labs/rpc";
import { readProtocolLogs } from "@invisi-labs/sdk/session-support";
import { PublicHistory, PublicHistoryStore, MemoryAtomicRecords } from "../index";
import {
    type CanonicalBlock,
    type CanonicalReceipt,
    type ChainReader,
    type ProtocolDataProvider,
    type Membership,
} from "@invisi-labs/protocol";
import { invisiCoreAbi, type Hex } from "@invisi-labs/protocol/contracts";
import { Interface, keccak256, getBytes } from "ethers";
import { expect, it, onTestFinished, vi } from "vitest";
import { createRequire } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SQLiteWalletStore, type SQLiteConnection } from "../storage/sqlite";
import { EncryptedWalletCodec } from "../storage/encrypted-codec";
import { MerkleFixture } from "../../../../test-support/merkle-fixture";
import { sessionOptions } from "../../../../test-support/session-options";
import clues from "../../../primitives/src/fmd/testdata/fmd-rust-vectors.json";
import vectors from "../../../primitives/src/wallet/testdata/wallet-note-vectors.json";
import { MemoryWalletStore } from "../index";
import { WalletSession } from "../wallet/WalletSession";
import { WalletUpdater } from "./WalletUpdater";

const hex = (n: bigint) => `0x${n.toString(16).padStart(64, "0")}` as Hex;
const context = {
    chainId: BigInt(vectors.context.chainId),
    protocolAddress: vectors.context.protocolAddress as Hex,
};
const token = vectors.context.tokenAddress as Hex;
const block = (number = 12n): CanonicalBlock => ({
    number,
    hash: hex(number),
    parentHash: hex(number - 1n),
    timestamp: BigInt(vectors.context.timestamp) + number,
});
function noteCandidate(transactionHash: Hex) {
    return {
        transactionHash,
        block: block(),
        treeId: 1n,
        leafIndex: 0,
        commitment: vectors.note.commitment as Hex,
        tokenAddress: token,
        ciphertext: vectors.note.ciphertext as Hex,
        clue: `0x${clues.vectors[0]!.clue}` as Hex,
        logIndex: 3,
        kind: "note",
    };
}
async function harness() {
    const tree = await MerkleFixture.create();
    await tree.insert(BigInt(vectors.note.commitment));
    const abi = new Interface(invisiCoreAbi);
    const event = (name: string, values: unknown[], logIndex: number) => ({
        ...abi.encodeEventLog(name, values),
        address: context.protocolAddress,
        transactionHash: hex(101n),
        logIndex,
    });
    const receipt: CanonicalReceipt = {
        block: block(),
        transactionHash: hex(101n),
        status: "success",
        logs: encodeNoteLogs(
            noteLogs(
                context,
                {
                    token,
                    commitments: [vectors.note.commitment as Hex],
                    deliveries: [
                        {
                            ciphertext: vectors.note.ciphertext as Hex,
                            clue: `0x${clues.vectors[0]!.clue}`,
                        },
                    ],
                    deadline: 2000n,
                },
                { transactionHash: hex(101n) }
            )
        ) as CanonicalReceipt["logs"],
    };
    let reorg = false;
    let spent = false;
    const treeRoots = new Map([[1n, hex(tree.getRoot())]]);
    const reader = {
        getChainId: async () => context.chainId,
        getCode: async () => "0x01",
        getBlock: async (n: bigint) => ({ ...block(n), hash: reorg ? hex(999n) : hex(n) }),
        getReceipt: vi.fn(async () => structuredClone(receipt)),
        isKnownRoot: async (_context: unknown, treeId: bigint, root: Hex) =>
            root === treeRoots.get(treeId),
        isSpent: vi.fn(async (_context, words: readonly Hex[]) => words.map(() => spent)),
        getCreditStatus: async () => 1 as const,
    } as unknown as ChainReader;
    const identity = ownerHex(BigInt(vectors.owner.ownerAddress));
    const viewing = new ViewingCapability(identity, vectors.owner.viewingPrivateKey as Hex);
    const protocol = new Protocol({
        deployment: {
            chainId: context.chainId,
            protocol: {
                address: context.protocolAddress,
                runtimeCodeHash: keccak256("0x01") as Hex,
                fromBlock: 0n,
            },
        },
    });
    const store = new MemoryWalletStore();
    const options = {
        wallet: Wallet.fromAddress(
            ReceivingAddress.from({
                ownerAddress: identity,
                viewingPublicKey: getBytes(vectors.credit.ownerReceivingKeys.viewingPublicKey),
                clueKey: getBytes(vectors.credit.ownerReceivingKeys.clueKey),
            })
        ),
        protocol,
        store,
        chainReader: reader,
    };
    const membership: Membership = {
        block: block(),
        treeId: 1n,
        leafIndex: 0,
        leaf: vectors.note.commitment as Hex,
        root: hex(tree.getRoot()),
        path: tree.getProof(0).merklePath,
    };
    const batch = {
        context,
        block: block(),
        transactionHashes: [hex(101n)],
    };
    let memberships = [membership];
    const protocolRpc = {
        getMembership: vi.fn(
            async (_context: unknown, input: { treeId: bigint; leafIndex: number }) => {
                const found = memberships.find(
                    (proof) => proof.treeId === input.treeId && proof.leafIndex === input.leafIndex
                );
                if (!found) throw new Error("missing candidate membership path");
                return found;
            }
        ),
        getStatus: async () => ({
            indexedHead: batch.block,
        }),
        getCreditTransitions: async (_: unknown, range: { toBlock: bigint }) => ({
            block: block(range.toBlock),
            transitions: [],
        }),

        getNoteUpdates: async () => ({
            block: batch.block,
            notes: batch.transactionHashes.map(noteCandidate),
        }),
    };
    const session = new WalletSession(
        sessionOptions({
            ...options,
            protocolRpc,
        })
    );
    const updater = new WalletUpdater({
        protocol,
        scope: session.scope,
        store,
        reader,
        viewing,
        protocolRpc,
    });
    return {
        session,
        updater,
        protocolRpc,
        membership,
        treeRoots,
        setMemberships: (proofs: Membership[]) => {
            memberships = proofs;
        },
        store,
        reader,
        options,
        batch,
        receipt,
        reorg: () => {
            reorg = true;
        },
        spent: () => {
            spent = true;
        },
    };
}

it("applies RPC-authenticated candidates without a public tree or scan coverage claim", async () => {
    const h = await harness();
    const result = await h.updater.applyUpdates(h.batch);
    expect(result.notes).toBe(1);
    expect((await h.session.balance(token)).availableKnown).toBe(70n);
    const state = await h.store.readSnapshot(h.session.scope);
    expect(state.observedThrough).toEqual({ number: 12n, hash: hex(12n) });
    expect(h.reader.getReceipt).toHaveBeenCalledWith(hex(101n));
});

it("does not expose scanning methods on the wallet session", async () => {
    const { session } = await harness();
    for (const name of ["sync", "resync", "startSync", "stopSync", "applyUpdates"])
        expect(name in session).toBe(false);
});

it("replays pages idempotently and refreshes spent state even with no incoming receipts", async () => {
    const h = await harness();
    await h.updater.applyUpdates(h.batch);
    await h.updater.applyUpdates(h.batch);
    h.spent();
    await h.updater.applyUpdates({
        ...h.batch,
        block: block(13n),
        transactionHashes: [],
    });
    expect(Object.keys((await h.store.readSnapshot(h.session.scope)).notes)).toHaveLength(1);
    expect((await h.session.balance(token)).availableKnown).toBe(0n);
});

it("checks known-note spent state without a separate secret capability", async () => {
    const h = await harness();
    const session = new WalletSession(sessionOptions(h.options));
    await h.updater.applyUpdates(h.batch);
    expect((await session.balance(token)).availableKnown).toBe(70n);
});

it("rejects missing or forged membership paths without partial inventory writes", async () => {
    const h = await harness();
    for (const memberships of [[], [{ ...h.membership, path: Array(16).fill(1n) }]]) {
        h.setMemberships(memberships);
        await expect(h.updater.applyUpdates(h.batch)).rejects.toThrow(/membership|path/i);
        expect((await h.store.readSnapshot(h.session.scope)).notes).toEqual({});
    }
});

it("rejects a candidate from a different deployment before receipt lookup", async () => {
    const h = await harness();
    await expect(
        h.updater.applyUpdates({ ...h.batch, context: { ...context, chainId: 1n } })
    ).rejects.toThrow(/deployment|context/i);
    expect(h.reader.getReceipt).not.toHaveBeenCalled();
});

it("rejects missing, reverted and out-of-range canonical receipts", async () => {
    const h = await harness();
    for (const receipt of [
        null,
        { ...h.receipt, status: "reverted" },
        { ...h.receipt, block: block(13n) },
    ]) {
        h.reader.getReceipt = async () => receipt as CanonicalReceipt | null;
        await expect(h.updater.applyUpdates(h.batch)).rejects.toThrow(/receipt|range/i);
        expect((await h.store.readSnapshot(h.session.scope)).notes).toEqual({});
    }
});

it("invalidates known inventory on reorg and requires explicit rebuilding", async () => {
    const h = await harness();
    await h.updater.applyUpdates(h.batch);
    h.reorg();
    await expect(h.updater.applyUpdates(h.batch)).rejects.toThrow(/canonical|reorg/i);
    const state = await h.store.readSnapshot(h.session.scope);
    expect(state.invalidated).toBeTruthy();
    expect((await h.session.balance(token)).availableKnown).toBeNull();
});

it("honors cancellation before reading or writing wallet state", async () => {
    const h = await harness();
    const controller = new AbortController();
    controller.abort();
    await expect(h.updater.applyUpdates(h.batch, { signal: controller.signal })).rejects.toThrow();
    expect(h.reader.getReceipt).not.toHaveBeenCalled();
    expect((await h.store.readSnapshot(h.session.scope)).notes).toEqual({});
});

it("accepts late historical pages at the same observation block without claiming completeness", async () => {
    const h = await harness();
    await h.updater.applyUpdates({ ...h.batch, transactionHashes: [] });
    await h.updater.applyUpdates(h.batch);
    expect((await h.session.balance(token)).availableKnown).toBe(70n);
    await expect(h.updater.applyUpdates({ ...h.batch, block: block(11n) })).rejects.toThrow(
        /checkpoint/i
    );
});

it("rebuilds invalidated inventory explicitly while preserving uncertain operation reservations", async () => {
    const h = await harness();
    await h.updater.applyUpdates(h.batch);
    await h.store.transaction(h.session.scope, (draft) => {
        draft.invalidated = "reorg";
        draft.operations.pending = {
            id: "pending",
            status: "submitted",
            inputs: [vectors.note.commitment],
        };
        draft.reservations[vectors.note.commitment] = "pending";
    });
    await expect(h.updater.applyUpdates(h.batch)).rejects.toThrow(/rebuild/i);
    await h.updater.applyUpdates(h.batch, { reset: true });
    const state = await h.store.readSnapshot(h.session.scope);
    expect(state.invalidated).toBeUndefined();
    expect(state.operations.pending!.status).toBe("reorged");
    expect(state.reservations[vectors.note.commitment]).toBe("pending");
});

it("does not overwrite a concurrent inventory mutation with an incomplete spent observation", async () => {
    const h = await harness();
    h.reader.isSpent = async (_, words) => {
        await h.store.transaction(h.session.scope, (draft) => {
            draft.operations.concurrent = { id: "concurrent", status: "prepared", inputs: [] };
        });
        return words.map(() => false);
    };
    await expect(h.updater.applyUpdates(h.batch)).rejects.toThrow(/changed|retry/i);
    const state = await h.store.readSnapshot(h.session.scope);
    expect(state.notes).toEqual({});
    expect(state.operations.concurrent).toBeDefined();
});

it("rejects a changed chain during processing without committing candidate notes", async () => {
    const h = await harness();
    h.reader.isSpent = async (_, words) => {
        h.reorg();
        return words.map(() => false);
    };
    await expect(h.updater.applyUpdates(h.batch)).rejects.toThrow(/canonical/i);
    const state = await h.store.readSnapshot(h.session.scope);
    expect(state.notes).toEqual({});
    expect(state.invalidated).toBeTruthy();
});

it.each([
    { validChild: false, crossTree: false },
    { validChild: true, crossTree: false },
    { validChild: false, crossTree: true },
    { validChild: true, crossTree: true },
])(
    "recovers deferred usage and authenticates child memo across ordered trees: %j",
    async ({ validChild, crossTree }) => {
        const h = await harness(),
            p = vectors.credit;
        const inputTree = await MerkleFixture.create();
        if (crossTree) await inputTree.insert(1n);
        await inputTree.insert(BigInt(p.commitment));
        const outputTree = crossTree ? await MerkleFixture.create() : inputTree;
        const parentIndex = crossTree ? 1 : 0,
            childIndex = crossTree ? 0 : 1,
            outputTreeId = crossTree ? 2n : 1n;
        await outputTree.insert(BigInt(p.draw.stateCommitment));
        const ordinary = await computeNoteCommitment(
            context.chainId,
            BigInt(context.protocolAddress),
            await computeNoteIdentity(BigInt(p.spenderWalletIdentity), 12345n),
            BigInt(token),
            30n
        );
        await outputTree.insert(BigInt(ordinary));
        const abi = new Interface(invisiCoreAbi),
            clue = `0x${clues.vectors[0]!.clue}`;
        const event = (
            name: string,
            args: Record<string, unknown>,
            hash: Hex,
            logIndex: number
        ) => ({
            ...abi.encodeEventLog(
                name,
                abi.getEvent(name)!.inputs.map((field) => args[field.name])
            ),
            address: context.protocolAddress,
            transactionHash: hash,
            logIndex,
        });
        const corrupt = { ciphertext: "0x05" + "11".repeat(483), clue };
        const parent = vectors.memoVectors.find(
            (v) => v.kind === "credit" && v.role === "owner" && v.name === "binary"
        )!;
        const parentState = await new ViewingCapability(
            ownerHex(BigInt(vectors.owner.ownerAddress)),
            vectors.owner.viewingPrivateKey as Hex
        ).decryptCredit(parent.ciphertext as Hex, {
            ...context,
            protocolAddress: BigInt(context.protocolAddress),
            tokenAddress: BigInt(token),
            outputCommitment: p.commitment as Hex,
            role: "owner",
        });
        const childMemo = new Uint8Array([65, 0, 255]);
        const cipher = validChild
            ? await encryptCreditState(
                  parentState.ownerReceivingKeys.viewingPublicKey,
                  {
                      ...parentState,
                      note: {
                          ...parentState.note,
                          ...applyCreditDrawUsage(parentState.note, 30n, block(13n).timestamp),
                          nonce: BigInt(p.draw.state.nonce),
                          payload: creditV1.encode({ memo: childMemo }),
                      },
                  },
                  {
                      ...context,
                      protocolAddress: BigInt(context.protocolAddress),
                      outputCommitment: p.draw.stateCommitment as Hex,
                      role: "owner",
                  }
              )
            : undefined;
        const childDelivery = cipher
            ? { ciphertext: `0x${Buffer.from(cipher).toString("hex")}`, clue }
            : corrupt;
        const created: CanonicalReceipt = {
            block: block(),
            transactionHash: hex(101n),
            status: "success",
            logs: [
                event(
                    "CommitmentsInserted",
                    { treeId: 1n, startLeafIndex: parentIndex, commitments: [p.commitment] },
                    hex(101n),
                    0
                ),
                event(
                    "CreditCreated",
                    {
                        token,
                        owner: ownerHex(p.ownerWalletIdentity),
                        outputTreeId: 1n,
                        grantId: 1n,
                        creditCommitment: p.commitment,
                        leafIndex: parentIndex,
                        deliveries: [
                            { ciphertext: parent.ciphertext, clue },
                            { ciphertext: p.spenderCiphertext, clue },
                        ],
                        deadline: 2000000100n,
                        feeRecipient: "0x0000000000000000000000000000000000000000",
                        feeAmount: 0n,
                    },
                    hex(101n),
                    1
                ),
            ] as CanonicalReceipt["logs"],
        };
        const drawn: CanonicalReceipt = {
            block: block(crossTree ? 12n : 13n),
            transactionHash: hex(102n),
            status: "success",
            logs: [
                event(
                    "CommitmentsInserted",
                    {
                        treeId: outputTreeId,
                        startLeafIndex: childIndex,
                        commitments: [p.draw.stateCommitment, ordinary],
                    },
                    hex(102n),
                    2
                ),
                event(
                    "CreditStateTransition",
                    {
                        outputTreeId,
                        noteCommitment: ordinary,
                        state: {
                            sources: [{ treeId: 1n, merkleRoot: hex(inputTree.getRoot()) }],
                            payers: [{ payer: ownerHex(p.ownerWalletIdentity), amount: 30n }],
                            grantRefs: [{ payerIndex: 0n, grantId: 1n }],
                            nullifiers: [p.nullifier],
                            creditCommitments: [p.draw.stateCommitment],
                            recoveryAmounts: [p.draw.recoveryAmount],
                        },
                        creditLeafIndices: [childIndex],
                        creditDeliveries: [childDelivery, corrupt],
                    },
                    hex(102n),
                    3
                ),
                event(
                    "CreditDraw",
                    {
                        token,
                        outputTreeId,
                        noteCommitment: ordinary,
                        noteLeafIndex: childIndex + 1,
                        totalAmount: 30n,
                        deadline: 2000000100n,
                        feeRecipient: "0x0000000000000000000000000000000000000000",
                        feeAmount: 0n,
                        delivery: { ciphertext: "0x", clue: "0x" },
                    },
                    hex(102n),
                    4
                ),
            ] as CanonicalReceipt["logs"],
        };
        h.reader.getReceipt = async (hash) => structuredClone(hash === hex(101n) ? created : drawn);
        h.treeRoots.set(1n, hex(inputTree.getRoot()));
        h.treeRoots.set(outputTreeId, hex(outputTree.getRoot()));
        h.reader.isSpent = async (_, words) => words.map((value) => value === p.nullifier);
        h.setMemberships([
            {
                treeId: 1n,
                leafIndex: parentIndex,
                leaf: p.commitment as Hex,
                root: hex(inputTree.getRoot()),
                path: inputTree.getProof(parentIndex).merklePath,
                block: block(13n),
            },
            {
                treeId: outputTreeId,
                leafIndex: childIndex,
                leaf: p.draw.stateCommitment as Hex,
                root: hex(outputTree.getRoot()),
                path: outputTree.getProof(childIndex).merklePath,
                block: block(13n),
            },
        ]);
        await h.updater.applyUpdates({
            context,
            block: block(13n),
            transactionHashes: [hex(102n), hex(101n)],
        });
        const state = await h.store.readSnapshot(h.session.scope),
            successor = state.credits[p.draw.stateCommitment + ":owner"]!;
        expect(successor.state.note).not.toHaveProperty("amount");
        expect(successor.state.note.dailySpent).toBe(30n);
        expect(successor.state.note.monthlySpent).toBe(30n);
        expect(successor.state.note.totalSpent).toBe(30n);
        if (validChild)
            expect(creditV1.decode(successor.state.note.payload!).memo).toEqual(childMemo);
        else expect(successor.state.note).not.toHaveProperty("payload");
        expect(
            creditV1.decode(state.credits[p.commitment + ":owner"]!.state.note.payload!).memo
        ).toEqual(new Uint8Array([0, 255, 128, 0, 17]));
        expect(successor.spent).toBe("unspent");
        expect(successor.receivingKeySource).toEqual({ kind: "draw", commitment: p.commitment });
        expect(state.credits[p.commitment + ":owner"]!.spent).toBe("spent");
        expect(state.credits[ordinary + ":owner"]).toBeUndefined();
        if (!crossTree) {
            const protocol = new Protocol({
                deployment: {
                    chainId: context.chainId,
                    protocol: {
                        address: context.protocolAddress,
                        runtimeCodeHash: keccak256("0x01") as Hex,
                        fromBlock: 12n,
                    },
                },
            });
            const rpc = {
                getStatus: async () => ({
                    indexedHead: block(13n),
                }),
                getNoteUpdates: async (_context: unknown, range: { toBlock: bigint }) => ({
                    block: block(range.toBlock),
                    notes: [],
                }),
                getCreditTransitions: async (
                    _context: unknown,
                    range: { fromBlock: bigint; toBlock: bigint }
                ) => ({
                    block: block(range.toBlock),
                    transitions: [created, drawn]
                        .filter(
                            (r) =>
                                r.block.number >= range.fromBlock && r.block.number <= range.toBlock
                        )
                        .map((r) => ({ transactionHash: r.transactionHash })),
                }),
                getMembership: async (
                    _context: unknown,
                    input: { leafIndex: number; commitment: Hex },
                    anchor: CanonicalBlock
                ) => ({
                    block: anchor,
                    treeId: 1n,
                    leafIndex: input.leafIndex,
                    leaf: input.commitment,
                    root: hex(outputTree.getRoot()),
                    path: outputTree.getProof(input.leafIndex).merklePath,
                }),
            };
            const compactRpc = {
                ...rpc,
                getStatus: async () => ({ indexedHead: block(15n) }),
                getMembership: vi.fn(rpc.getMembership),
            };
            const compact = compactFixture(
                protocol,
                h.reader,
                compactRpc as unknown as ProtocolDataProvider,
                [created, drawn],
                13n
            );
            const compactStore = new MemoryWalletStore();
            const compactSession = new WalletSession(
                sessionOptions({
                    ...h.options,
                    protocol,
                    store: compactStore,
                    protocolRpc: compact.protocolRpc,
                    publicHistory: compact.history,
                })
            );
            const receipts = vi.spyOn(h.reader, "getReceipt");
            await refreshSession(compactSession, { toBlock: 13n, pageSize: 1 });
            const recovered = await compactStore.readSnapshot(compactSession.scope);
            expect(recovered.discoveryThrough?.number).toBe(13n);
            expect(compactRpc.getMembership.mock.calls.every(([, , at]) => at.number === 15n)).toBe(
                true
            );
            expect(
                recovered.credits[p.draw.stateCommitment + ":owner"]?.state.note.totalSpent
            ).toBe(30n);
            expect(recovered.credits[p.draw.stateCommitment + ":owner"]?.spent).toBe("unspent");
            expect(recovered.creditReplayFrom).toBeUndefined();
            expect(compact.requests).toEqual([
                { fromBlock: 12, toBlock: 13, direction: "backward" },
            ]);
            // A head observation can mark the parent spent before the index
            // publishes its draw. Keep it usable even with no recent rows.
            for (const role of ["owner", "spender"] as const) {
                const store = new MemoryWalletStore({ recentRecords: 0 });
                const keys = role === "owner" ? p.ownerReceivingKeys : p.spenderReceivingKeys;
                const wallet = Wallet.fromAddress(
                    ReceivingAddress.from({
                        ownerAddress: ownerHex(BigInt(vectors[role].ownerAddress)),
                        viewingPublicKey: getBytes(keys.viewingPublicKey),
                        clueKey: getBytes(keys.clueKey),
                    })
                );
                const open = () =>
                    new WalletSession(
                        sessionOptions({
                            ...h.options,
                            protocol,
                            store,
                            wallet,
                            protocolRpc: compact.protocolRpc,
                            publicHistory: compact.history,
                        })
                    );
                const early = open();
                await early.scanHistory(testDecryptor, { toBlock: 12n, inventoryOnly: true });
                const before = await store.readSnapshot(early.scope);
                expect(before.credits[p.commitment + ":" + role]?.spent).toBe("spent");
                expect(before.discoveryThrough?.number).toBe(12n);
                expect(before.observedThrough?.number).toBe(15n);
                await open().scanHistory(testDecryptor, { toBlock: 13n, inventoryOnly: true });
                const after = await store.readSnapshot(early.scope);
                expect(after.credits[p.draw.stateCommitment + ":" + role]).toMatchObject({
                    spent: "unspent",
                    receivingKeySource: { kind: "draw", commitment: p.commitment },
                    state: { note: { totalSpent: 30n } },
                });
                expect(after.creditReplayFrom).toBeUndefined();
            }
            expect(receipts).not.toHaveBeenCalled();
            receipts.mockRestore();
            const store = new MemoryWalletStore({ recentRecords: 0 });
            const session = new WalletSession(
                sessionOptions({
                    ...h.options,
                    protocol,
                    store,
                    protocolRpc:
                        rpc as unknown as import("@invisi-labs/protocol").ProtocolDataProvider,
                })
            );
            const pending = await session.refresh({ fromBlock: 12n, toBlock: 13n, pageSize: 1 });
            await pending.decrypt(testDecryptor);
            const replayed = await store.readSnapshot(session.scope);
            expect(replayed.credits[p.draw.stateCommitment + ":owner"]?.state.note.totalSpent).toBe(
                30n
            );
            expect(replayed.credits[p.draw.stateCommitment + ":owner"]?.spent).toBe("unspent");
            expect(replayed.creditReplayFrom).toBeUndefined();
            const repeatProgress: string[] = [];
            await session.scanHistory(testDecryptor, {
                pageSize: 1,
                onProgress: (progress) => {
                    if (progress.direction) repeatProgress.push(progress.direction);
                },
            });
            expect(repeatProgress).not.toContain("credit-recovery");
            if (!validChild) {
                const forwardStore = new MemoryWalletStore();
                const forward = new WalletSession(
                    sessionOptions({
                        ...h.options,
                        protocol,
                        store: forwardStore,
                        protocolRpc:
                            rpc as unknown as import("@invisi-labs/protocol").ProtocolDataProvider,
                    })
                );
                await (
                    await forward.refresh({ fromBlock: 12n, toBlock: 12n, pageSize: 1 })
                ).decrypt(testDecryptor);
                await (
                    await forward.refresh({ fromBlock: 13n, toBlock: 13n, pageSize: 1 })
                ).decrypt(testDecryptor);
                expect(
                    (await forwardStore.readSnapshot(forward.scope)).credits[
                        p.draw.stateCommitment + ":owner"
                    ]?.state.note.totalSpent
                ).toBe(30n);
            }
            const foreignStore = new MemoryWalletStore();
            const foreign = new WalletSession(
                sessionOptions({
                    ...h.options,
                    protocol,
                    store: foreignStore,
                    wallet: Wallet.fromAddress(
                        (await TestWallet.fromPrivateKey(new Uint8Array(32).fill(3))).getAddress()
                    ),
                    protocolRpc:
                        rpc as unknown as import("@invisi-labs/protocol").ProtocolDataProvider,
                })
            );
            const foreignProgress: string[] = [];
            await (
                await foreign.refresh({
                    fromBlock: 12n,
                    toBlock: 13n,
                    pageSize: 1,
                    onProgress: (progress) => {
                        if (progress.direction) foreignProgress.push(progress.direction);
                    },
                })
            ).decrypt({
                decryptNote: async () => ({ status: "authentication-failed" as const }),
                decryptCredit: async () => ({ status: "authentication-failed" as const }),
            });
            expect((await foreignStore.readSnapshot(foreign.scope)).credits).toEqual({});
            expect(foreignProgress).not.toContain("credit-recovery");
            if (!validChild) {
                const retryStore = new MemoryWalletStore({ recentRecords: 0 });
                const retrySession = new WalletSession(
                    sessionOptions({
                        ...h.options,
                        protocol,
                        store: retryStore,
                        protocolRpc:
                            rpc as unknown as import("@invisi-labs/protocol").ProtocolDataProvider,
                    })
                );
                const deferred = {
                    ...testDecryptor,
                    async decryptCredit(
                        envelope: Parameters<typeof testDecryptor.decryptCredit>[0],
                        at: Parameters<typeof testDecryptor.decryptCredit>[1]
                    ) {
                        if (at.outputCommitment === p.commitment && at.role === "owner")
                            return { status: "authentication-failed" as const };
                        return testDecryptor.decryptCredit(envelope, at);
                    },
                };
                await (
                    await retrySession.refresh({ fromBlock: 12n, toBlock: 13n, pageSize: 1 })
                ).decrypt(deferred);
                expect(
                    (await retryStore.readSnapshot(retrySession.scope)).credits[
                        p.draw.stateCommitment + ":owner"
                    ]
                ).toBeUndefined();
                await retrySession.retryUnresolved(testDecryptor);
                expect(
                    (await retryStore.readSnapshot(retrySession.scope)).credits[
                        p.draw.stateCommitment + ":owner"
                    ]?.state.note.totalSpent
                ).toBe(30n);
            }
        }
    }
);

it("never resurrects an already spent note from an inconsistent RPC observation", async () => {
    const h = await harness();
    h.spent();
    await h.updater.applyUpdates(h.batch);
    h.reader.isSpent = async (_, words) => words.map(() => false);
    await expect(
        h.updater.applyUpdates({
            ...h.batch,
            block: block(13n),
            transactionHashes: [],
        })
    ).rejects.toThrow(/spent observation conflict/i);
    expect((await h.session.balance(token)).availableKnown).toBe(0n);
});

function ownerHex(value: string | bigint): `0x${string}` {
    return `0x${BigInt(value).toString(16).padStart(40, "0")}`;
}

it("fetches membership only after decrypting an owned candidate", async () => {
    const h = await harness();
    await h.updater.applyUpdates(h.batch);
    expect(h.protocolRpc.getMembership).toHaveBeenCalledTimes(1);
    expect((await h.session.balance(token)).availableKnown).toBe(70n);
    h.protocolRpc.getMembership.mockClear();
    await h.updater.applyUpdates({ ...h.batch, block: block(13n), transactionHashes: [] });
    expect(h.protocolRpc.getMembership).not.toHaveBeenCalled();
});

it("rejects a service path rooted in a chain-unknown root", async () => {
    const h = await harness();
    h.reader.isKnownRoot = async () => false;
    await expect(h.updater.applyUpdates(h.batch)).rejects.toThrow(/membership|root/i);
    expect((await h.store.readSnapshot(h.session.scope)).notes).toEqual({});
});

it("accepts historical membership roots still known by the contract", async () => {
    const h = await harness();
    h.treeRoots.set(1n, hex(777n));
    h.reader.isKnownRoot = async (_, tree, root) => tree === 1n && root === h.membership.root;
    await h.updater.applyUpdates(h.batch);
    expect((await h.session.balance(token)).availableKnown).toBe(70n);
});

it("composes both RPCs and refreshes owned inventory without delegating wallet secrets", async () => {
    const h = await harness();
    const getNoteUpdates = vi.fn(async () => ({
        block: h.batch.block,
        notes: h.batch.transactionHashes.map(noteCandidate),
    }));
    const getMembership = vi.fn(async () => h.membership);
    const protocolRpc = {
        getStatus: async () => ({
            indexedHead: h.batch.block,
        }),
        getNoteUpdates,

        getCreditTransitions: async () => ({ block: h.batch.block, transitions: [] }),

        getMembership,
    };
    const session = new WalletSession(
        sessionOptions({
            ...h.options,
            protocolRpc,
        })
    );
    const result = await refreshSession(session, { fromBlock: 12n });
    expect(result.notes).toBe(1);
    expect((await session.balance(token)).availableKnown).toBe(70n);
    expect(getMembership).toHaveBeenCalledTimes(1);
    const sent = getNoteUpdates.mock.calls as unknown as Array<
        [unknown, { detectionKey: Uint8Array }]
    >;
    expect(sent[0]![1].detectionKey).toBeUndefined();
});

it("serializes entire multi-page refreshes while a provider request is pending", async () => {
    const h = await harness();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
        release = resolve;
    });
    let entered!: () => void;
    const pending = new Promise<void>((resolve) => {
        entered = resolve;
    });
    const calls: string[] = [];
    const protocolRpc = {
        getStatus: vi.fn(async () => {
            calls.push("status");
            return { indexedHead: block(13n) };
        }),
        getCreditTransitions: async (_: unknown, range: { toBlock: bigint }) => ({
            block: block(range.toBlock),
            transitions: [],
        }),
        getNoteUpdates: vi.fn(
            async (_context: unknown, range: { fromBlock: bigint; toBlock: bigint }) => {
                calls.push(`page:${range.fromBlock}`);
                if (calls.length === 2) {
                    entered();
                    await gate;
                }
                return {
                    block: block(range.toBlock),
                    notes:
                        range.fromBlock === 12n ? h.batch.transactionHashes.map(noteCandidate) : [],
                };
            }
        ),
        getMembership: vi.fn(async (_context: unknown, _input: unknown, at: CanonicalBlock) => ({
            ...h.membership,
            block: at,
        })),
    };
    const session = new WalletSession(
        sessionOptions({
            ...h.options,
            protocolRpc,
        })
    );
    const first = session.refresh({ fromBlock: 12n, toBlock: 13n, pageSize: 1 });
    await pending;
    const second = session.refresh({ fromBlock: 12n, toBlock: 13n, pageSize: 1 });
    await Promise.resolve();
    expect(protocolRpc.getStatus).toHaveBeenCalledTimes(1);
    expect(protocolRpc.getNoteUpdates).toHaveBeenCalledTimes(1);
    release();
    const results = await Promise.all([first, second]);
    expect(results.map((result) => result.block.number)).toEqual([13n, 13n]);
    expect(calls).toEqual(["status", "page:13", "status"]);
    await applyRefresh(results[0]!);
    await expect(applyRefresh(results[1]!)).rejects.toThrow(/wallet changed/);
    expect((await session.balance(token)).availableKnown).toBe(70n);
    expect(Object.keys((await h.store.readSnapshot(session.scope)).notes)).toHaveLength(1);
});

it("stages without writes and validates App plaintext before committing", async () => {
    const h = await harness();
    const pending = await h.session.refresh({ fromBlock: 12n, toBlock: 12n });
    expect((await h.store.readSnapshot(h.session.scope)).revision).toBe(0);
    const forged = {
        ...testDecryptor,
        async decryptNote(...args: Parameters<typeof testDecryptor.decryptNote>) {
            const bytes = (await testDecryptor.decryptNote(...args))!;
            if (!(bytes instanceof Uint8Array)) throw Error("expected plaintext");
            bytes[47] = bytes[47]! ^ 1;
            return bytes;
        },
    };
    await expect(pending.decrypt(forged)).rejects.toThrow(/commitment/);
    expect((await h.store.readSnapshot(h.session.scope)).revision).toBe(0);
    const result = await pending.decrypt(testDecryptor);
    expect(result.notes).toBe(1);
    expect((await h.store.readSnapshot(h.session.scope)).revision).toBe(1);
    await expect(pending.decrypt(testDecryptor)).rejects.toThrow(/applied/);
});

it("requires fresh preparation after state changes or canonical history changes", async () => {
    const h = await harness();
    const pending = await h.session.refresh({ fromBlock: 12n, toBlock: 12n });
    await h.store.transaction(h.session.scope, (state) => {
        state.operations.changed = { id: "changed", status: "prepared", inputs: [] };
    });
    await expect(applyRefresh(pending)).rejects.toThrow(/wallet changed/);
    const fresh = await h.session.refresh({ fromBlock: 12n, toBlock: 12n });
    h.reorg();
    await expect(applyRefresh(fresh)).rejects.toThrow(/canonical|reorg/);
    const state = await h.store.readSnapshot(h.session.scope);
    expect(state.notes).toEqual({});
    expect(state.discoveryThrough).toBeUndefined();
    expect(state.revision).toBe(1);
});

it("accepts explicit nonrecipients and rejects simultaneous decrypt attempts", async () => {
    const h = await harness();
    const pending = await h.session.refresh({ fromBlock: 12n, toBlock: 12n });
    const decryptor = { decryptNote: async () => null, decryptCredit: async () => null };
    const first = pending.decrypt(decryptor);
    await expect(pending.decrypt(decryptor)).rejects.toThrow(/applying/);
    expect((await first).notes).toBe(0);
    expect((await h.store.readSnapshot(h.session.scope)).notes).toEqual({});
});

it("keeps an entire refresh pending when App decryption fails", async () => {
    const h = await harness();
    const pending = await h.session.refresh({ fromBlock: 12n, toBlock: 12n });
    await expect(
        pending.decrypt({
            ...testDecryptor,
            decryptNote: async () => {
                throw new Error("App wallet locked");
            },
        })
    ).rejects.toThrow("App wallet locked");
    const before = await h.store.readSnapshot(h.session.scope);
    expect(before.revision).toBe(0);
    expect(before.discoveryThrough).toBeUndefined();
    expect(before.notes).toEqual({});
    await applyRefresh(pending);
    expect((await h.store.readSnapshot(h.session.scope)).revision).toBe(1);
});

function compactFixture(
    protocol: Protocol,
    reader: ChainReader,
    provider: ProtocolDataProvider,
    receipts: CanonicalReceipt[],
    through: bigint,
    respond?: (method: string) => unknown
) {
    const requests: { fromBlock: number; toBlock: number; direction: string }[] = [];
    const client = new ProtocolRpcClient({
        url: "http://localhost/v1",
        deployment: protocol.deployment,
        reader,
        fetch: async (_, init) => {
            const {
                id,
                method,
                params: [request],
            } = JSON.parse(init!.body as string);
            const response = (result: unknown) =>
                new Response(
                    JSON.stringify({ jsonrpc: "2.0", id, result }, (_, v) =>
                        typeof v === "bigint" ? String(v) : v
                    )
                );
            if (method !== "invisi_getEvents") {
                if (!respond) throw Error("unexpected RPC method");
                return response(respond(method));
            }
            requests.push(request);
            const from = request.fromBlock,
                end = Math.min(Number(through), request.toBlock);
            const blocks = receipts
                .filter((r) => r.block.number >= from && r.block.number <= end)
                .map((r) => ({
                    height: Number(r.block.number),
                    hash: r.block.hash,
                    parentHash: r.block.parentHash,
                    timestamp: Number(r.block.timestamp),
                    part: 0,
                    parts: 1,
                    transactions: [
                        {
                            txIndex: 1,
                            txHash: r.transactionHash,
                            changes: readProtocolLogs(r, context.protocolAddress).map((l) => ({
                                name: l.eventName,
                                emitter: l.address,
                                logIndex: l.logIndex,
                                args: l.args,
                            })),
                        },
                    ],
                }));
            if (request.direction === "backward") blocks.reverse();
            const result = {
                compactVersion: 1,
                chainId: String(context.chainId),
                protocolAddress: context.protocolAddress,
                direction: request.direction,
                covered:
                    end < from
                        ? null
                        : {
                              from,
                              through: end,
                              endHash: (await reader.getBlock(BigInt(end))).hash,
                          },
                blocks,
                nextCursor: null,
            };
            return response(result);
        },
    });
    const protocolRpc = respond
        ? client
        : { ...provider, scanEvents: client.scanEvents.bind(client) };
    const history = new PublicHistory({
        protocol,
        reader,
        protocolRpc,
        source: "compact",
        store: new PublicHistoryStore(new MemoryAtomicRecords(), { persistent: false }),
    });
    return {
        client,
        history,
        protocolRpc,
        requests,
        finalize: (n: bigint) => {
            through = n;
        },
    };
}

async function sharedHarness() {
    const h = await harness();
    const { PublicHistory, PublicHistoryStore, MemoryAtomicRecords } = await import("../index");
    const protocol = new Protocol({
        deployment: {
            chainId: context.chainId,
            protocol: {
                address: context.protocolAddress,
                runtimeCodeHash: keccak256("0x01") as Hex,
                fromBlock: 12n,
            },
        },
    });
    let head = 16n;
    let forkFrom: bigint | undefined;
    const canonical = (n: bigint) =>
        forkFrom !== undefined && n >= forkFrom
            ? {
                  ...block(n),
                  hash: hex(n + 1000n),
                  parentHash: n === forkFrom ? hex(n - 1n) : hex(n - 1n + 1000n),
              }
            : block(n);
    vi.spyOn(h.reader, "getBlock").mockImplementation(async (n) => canonical(n));
    const rpc = {
        ...h.protocolRpc,

        getStatus: async () => {
            const finalized = await h.reader.getBlockByTag?.("finalized");
            const available = (block: CanonicalBlock) => ({ status: "available" as const, block });
            return {
                indexedHead: canonical(head),
                ...(finalized
                    ? {
                          finality: {
                              latest: available(canonical(head)),
                              safe: available(canonical(head)),
                              finalized: available(finalized),
                          },
                      }
                    : {}),
            };
        },
        getNoteUpdates: vi.fn(async (_: unknown, r: { fromBlock: bigint; toBlock: bigint }) => ({
            block: canonical(r.toBlock),
            notes: r.fromBlock <= 12n && r.toBlock >= 12n ? [noteCandidate(hex(101n))] : [],
        })),
        getCreditTransitions: async (_: unknown, r: { toBlock: bigint }) => ({
            block: canonical(r.toBlock),
            transitions: [],
        }),
        getMembership: vi.fn(async (_: unknown, _input: unknown, anchor: CanonicalBlock) => ({
            ...h.membership,
            block: anchor,
        })),
    };
    const history = new PublicHistory({
        protocol,
        reader: h.reader,
        protocolRpc: rpc,
        store: new PublicHistoryStore(new MemoryAtomicRecords(), { persistent: false }),
    });
    const options = { ...h.options, protocol, protocolRpc: rpc, publicHistory: history };
    const a = new WalletSession(sessionOptions(options));
    const b = new WalletSession(
        sessionOptions({
            ...options,
            wallet: Wallet.fromAddress(
                (await TestWallet.fromPrivateKey(new Uint8Array(32).fill(2))).getAddress()
            ),
        })
    );
    return {
        ...h,
        a,
        b,
        history,
        rpc,
        options,
        head: (value: bigint) => {
            head = value;
        },
        fork: (from: bigint) => {
            forkFrom = from;
        },
    };
}
it("shares authenticated public receipts across independent accounts and resumes empty ranges", async () => {
    const h = await sharedHarness();
    await h.a.synchronizeHistory({ toBlock: 16n, pageSize: 2 });
    expect(h.reader.getReceipt).toHaveBeenCalledTimes(1);
    expect(h.rpc.getMembership).toHaveBeenCalledTimes(1);
    await h.a.scanHistory(testDecryptor);
    const detect = vi.fn(
        async (
            candidates: readonly import("@invisi-labs/primitives").DeliveryDetectionCandidate[]
        ) => ({
            ownerAddress: h.b.scope.ownerAddress,
            results: candidates.map(() => "not-recipient" as const),
        })
    );
    const decryptNote = vi.fn(async () => {
        throw Error("must not decrypt rejected candidates");
    });
    await h.b.scanHistory({ detect, decryptNote, decryptCredit: decryptNote }, { offline: true });
    expect(detect.mock.calls[0]![0][0]).toMatchObject({
        chainId: context.chainId,
        protocolAddress: BigInt(context.protocolAddress),
        tokenAddress: BigInt(token),
        outputCommitment: vectors.note.commitment,
        clue: `0x${clues.vectors[0]!.clue}`,
        role: "funds",
        ownerAddress: h.b.scope.ownerAddress,
    });
    expect(decryptNote).not.toHaveBeenCalled();
    await h.b.scanHistory({ detect, decryptNote, decryptCredit: decryptNote }, { offline: true });
    expect(detect).toHaveBeenCalledTimes(1);
    expect(h.reader.getReceipt).toHaveBeenCalledTimes(1);
    expect(h.rpc.getNoteUpdates).toHaveBeenCalledTimes(3);
    expect((await h.store.readSnapshot(h.a.scope)).discoveryThrough?.number).toBe(16n);
    expect((await h.store.readSnapshot(h.b.scope)).notes).toEqual({});
    const restarted = new WalletSession(sessionOptions({ ...h.options, wallet: h.options.wallet }));
    await restarted.scanHistory(testDecryptor, { offline: true });
    expect(h.reader.getReceipt).toHaveBeenCalledTimes(1);
    h.head(18n);
    h.spent();
    await h.history.synchronize({ toBlock: 18n });
    await h.a.refreshState();
    expect((await h.a.balance(token)).availableKnown).toBe(0n);
    expect((await h.store.readSnapshot(h.a.scope)).discoveryThrough?.number).toBe(16n);
    await h.a.scanHistory(testDecryptor);
    expect((await h.store.readSnapshot(h.a.scope)).discoveryThrough?.number).toBe(18n);
});
it("keeps ambiguous candidates, retries them, and never advances a failed private batch", async () => {
    const h = await sharedHarness();
    await h.history.synchronize({ pageSize: 1 });
    const ambiguous = {
        async decryptNote() {
            return { status: "authentication-failed" as const };
        },
        decryptCredit: testDecryptor.decryptCredit,
    };
    await h.a.scanHistory(ambiguous);
    expect(Object.keys((await h.store.readSnapshot(h.a.scope)).unresolvedDeliveries!)).toHaveLength(
        1
    );
    expect((await h.a.balance(token)).availableKnown).toBeNull();
    expect(await h.a.getScanStatus()).toMatchObject({
        assetCompleteness: "unknown",
        unresolvedCount: 1,
    });
    await h.a.retryUnresolved(testDecryptor);
    const resolved = await h.store.readSnapshot(h.a.scope);
    expect(resolved.unresolvedDeliveries).toBeUndefined();
    expect(resolved.discoveryThrough?.number).toBe(16n);
    expect((await h.a.balance(token)).availableKnown).toBe(70n);
    for (const reason of ["locked", "cancelled", "session expired", "wrong account"]) {
        const isolatedStore = new MemoryWalletStore();
        const isolated = new WalletSession(sessionOptions({ ...h.options, store: isolatedStore }));
        await expect(
            isolated.scanHistory({
                async decryptNote() {
                    throw Error(reason);
                },
                decryptCredit: testDecryptor.decryptCredit,
            })
        ).rejects.toThrow(reason);
        expect((await isolatedStore.readSnapshot(isolated.scope)).discoveryThrough).toBeUndefined();
    }
});
it("isolates subscriber cancellation while coalescing public downloads", async () => {
    const h = await sharedHarness();
    const controller = new AbortController();
    const a = h.history.synchronize({ signal: controller.signal, pageSize: 1 });
    const { PublicHistory } = await import("../index");
    const second = new PublicHistory(h.history.options);
    const b = second.synchronize({ fromBlock: 12n, toBlock: 16n, pageSize: 1 });
    controller.abort(Error("A cancelled"));
    await expect(a).rejects.toThrow("A cancelled");
    await b;
    expect(h.reader.getReceipt).toHaveBeenCalledTimes(1);
    expect(h.rpc.getNoteUpdates).toHaveBeenCalledTimes(5);
});

it("fences every account after a real fork and preserves in-flight records during rebuild", async () => {
    const h = await sharedHarness();
    await h.history.synchronize({ pageSize: 2 });
    await h.a.scanHistory(testDecryptor);
    await h.b.scanHistory({
        async decryptNote() {
            return null;
        },
        async decryptCredit() {
            return null;
        },
    });
    await h.store.transaction(h.a.scope, (draft) => {
        draft.operations.pending = {
            id: "pending",
            status: "submitted",
            inputs: [],
            transactionHash: hex(909n),
            payload: { externalized: true },
        };
    });
    h.fork(14n);
    await h.history.synchronize({ fromBlock: 16n, toBlock: 16n, pageSize: 2 });
    expect((await h.history.snapshot()).generation).toBe(2);
    expect((await h.a.balance(token)).invalidated).toBe(true);
    expect((await h.b.balance(token)).invalidated).toBe(true);
    await expect(h.a.scanHistory(testDecryptor)).rejects.toThrow("rebuild required");
    await h.a.scanHistory(testDecryptor, { reset: true });
    expect((await h.a.balance(token)).availableKnown).toBe(70n);
    expect((await h.store.readSnapshot(h.a.scope)).operations.pending!.status).toBe("reorged");
    expect((await h.store.readSnapshot(h.a.scope)).discoveryThrough?.hash).toBe(hex(1016n));
});
it("records committed progress and retains earlier private batches when a later batch fails", async () => {
    const h = await sharedHarness();
    await h.history.synchronize({ pageSize: 1 });
    const progress = vi.fn();
    let fail = true;
    const store = {
        persistent: false,
        readSnapshot: h.store.readSnapshot.bind(h.store),
        transaction: async <T>(
            scope: import("../storage/state").WalletScope,
            mutate: (draft: import("../storage/state").WalletState) => T
        ) =>
            h.store.transaction(scope, (draft) => {
                const result = mutate(draft);
                if (fail && draft.discoveryRanges?.some((range) => range.fromBlock === 14n))
                    throw Error("disk full");
                return result;
            }),
    };
    const session = new WalletSession(sessionOptions({ ...h.options, store }));
    await expect(session.scanHistory(testDecryptor, { onProgress: progress })).rejects.toThrow(
        "disk full"
    );
    expect((await h.store.readSnapshot(session.scope)).discoveryRanges?.[0]?.fromBlock).toBe(15n);
    expect(
        progress.mock.calls
            .filter(([p]) => p.state === "committed")
            .map(([p]) => p.accountRanges?.[0]?.fromBlock)
    ).toEqual([16n, 15n]);
    fail = false;
    await session.scanHistory(testDecryptor);
    expect((await h.store.readSnapshot(session.scope)).discoveryThrough?.number).toBe(16n);
});

it("requires explicit re-download for evicted history and never downloads during offline scan", async () => {
    const h = await sharedHarness();
    await h.history.synchronize({ pageSize: 1 });
    await h.history.pruneBefore(14n);
    await expect(h.a.scanHistory(testDecryptor, { offline: true })).rejects.toThrow(/unavailable/);
    expect(h.rpc.getNoteUpdates).toHaveBeenCalledTimes(5);
    await h.history.synchronize({ fromBlock: 12n, toBlock: 13n, pageSize: 1 });
    await h.a.scanHistory(testDecryptor, { offline: true });
    expect((await h.a.getScanStatus()).assetCompleteness).toBe("complete");
    expect((await h.a.balance(token)).availableKnown).toBeNull();
    await h.a.refreshState();
    expect((await h.a.balance(token)).availableKnown).toBe(70n);
});

it("invalidates known state when the chain forks during a cached account scan", async () => {
    const h = await sharedHarness();
    await h.history.synchronize({ pageSize: 1 });
    await h.a.scanHistory(testDecryptor);
    h.fork(14n);
    await expect(h.a.refreshState()).rejects.toThrow(/canonical history changed/);
    expect(await h.a.getScanStatus()).toMatchObject({
        invalidated: true,
        assetCompleteness: "unknown",
    });
});

it("scans an arbitrarily long range through a tiny cache without repeatedly downloading it", async () => {
    const h = await sharedHarness();
    const { PublicHistory, PublicHistoryStore, MemoryAtomicRecords } = await import("../index");
    const history = new PublicHistory({
        ...h.history.options,
        store: new PublicHistoryStore(new MemoryAtomicRecords(), {
            persistent: false,
            retention: { maxPages: 1, maxBytes: 100_000, maxPageBytes: 50_000 },
        }),
    });
    const a = new WalletSession(sessionOptions({ ...h.options, publicHistory: history }));
    const progress = vi.fn();
    const pending = await a.refresh({
        fromBlock: 12n,
        toBlock: 16n,
        pageSize: 1,
        onProgress: progress,
    });
    await pending.decrypt(testDecryptor);
    expect(progress.mock.calls.at(-1)![0]).toMatchObject({
        state: "committed",
        publicThrough: { number: 16n },
        accountThrough: { number: 16n },
    });
    expect((await h.store.readSnapshot(a.scope)).discoveryThrough?.number).toBe(16n);
    expect(h.rpc.getNoteUpdates).toHaveBeenCalledTimes(5);
    expect((await history.snapshot()).pages).toHaveLength(1);
});

it("restores archived externalized journals and reservations before rebuilding after a fork", async () => {
    const h = await sharedHarness();
    const store = new MemoryWalletStore({ recentRecords: 0 });
    const session = new WalletSession(sessionOptions({ ...h.options, store }));
    await h.history.synchronize({ pageSize: 1 });
    await session.scanHistory(testDecryptor);
    await store.transaction(session.scope, (draft) => {
        draft.notes[vectors.note.commitment]!.spent = "spent";
        draft.operations.archived = {
            id: "archived",
            status: "confirmed",
            inputs: [vectors.note.commitment],
            confirmedAt: { number: 16n, hash: hex(16n) },
            transactionHash: hex(1001n),
            payload: { externalized: true },
        };
    });
    expect((await store.readSnapshot(session.scope)).operations.archived).toBeUndefined();
    h.fork(14n);
    await h.history.synchronize({ toBlock: 16n });
    await session.scanHistory(testDecryptor, { reset: true });
    const rebuilt = await store.readSnapshot(session.scope);
    expect(rebuilt.operations.archived?.status).toBe("reorged");
    expect(rebuilt.reservations[vectors.note.commitment]).toBe("archived");
    expect((await session.balance(token)).availableKnown).toBe(0n);
});

it("backfills old history without evicting recent pages or downloading the staged page twice", async () => {
    const h = await sharedHarness();
    const { PublicHistory, PublicHistoryStore, MemoryAtomicRecords } = await import("../index");
    const history = new PublicHistory({
        ...h.history.options,
        store: new PublicHistoryStore(new MemoryAtomicRecords(), {
            persistent: false,
            retention: { maxPages: 1, maxBytes: 100_000, maxPageBytes: 50_000 },
        }),
    });
    await history.synchronize({ fromBlock: 12n, toBlock: 16n, pageSize: 1 });
    const a = new WalletSession(sessionOptions({ ...h.options, publicHistory: history }));
    const pending = await a.refresh({ fromBlock: 12n, toBlock: 16n, pageSize: 1 });
    expect((await history.snapshot()).pages.map((p) => p.block.number)).toEqual([16n]);
    await pending.decrypt(testDecryptor);
    expect((await h.store.readSnapshot(a.scope)).discoveryThrough?.number).toBe(16n);
    expect(h.rpc.getNoteUpdates).toHaveBeenCalledTimes(9);
    expect((await history.snapshot()).pages.map((p) => p.block.number)).toEqual([16n]);
});

it("catches up the public head before descending history and resumes completed coverage", async () => {
    const h = await sharedHarness();
    await h.history.synchronize({ fromBlock: 14n, toBlock: 14n, pageSize: 1 });
    h.rpc.getNoteUpdates.mockClear();
    h.head(18n);
    await h.history.synchronize({ pageSize: 1 });
    expect(h.rpc.getNoteUpdates.mock.calls.map(([, range]) => range.fromBlock)).toEqual([
        15n,
        16n,
        17n,
        18n,
        13n,
        12n,
    ]);
    expect((await h.history.snapshot()).through?.number).toBe(18n);
    h.rpc.getNoteUpdates.mockClear();
    h.head(19n);
    await h.history.synchronize({ pageSize: 1 });
    expect(h.rpc.getNoteUpdates.mock.calls.map(([, range]) => range.fromBlock)).toEqual([19n]);
});
it("exposes recent funds before historical recovery without claiming complete history", async () => {
    const h = await sharedHarness();
    h.receipt.block = block(16n);
    vi.mocked(h.reader.getReceipt).mockImplementation(async () => structuredClone(h.receipt));
    h.rpc.getNoteUpdates.mockImplementation(async (_context, range) => ({
        block: block(range.toBlock),
        notes:
            range.fromBlock <= 16n && range.toBlock >= 16n
                ? [{ ...noteCandidate(hex(101n)), block: block(16n) }]
                : [],
    }));
    await h.history.synchronize({ pageSize: 1 });
    const controller = new AbortController();
    await expect(
        h.a.scanHistory(testDecryptor, {
            signal: controller.signal,
            onProgress: (p) => {
                if (p.state === "committed") controller.abort(Error("pause recovery"));
            },
        })
    ).rejects.toThrow("pause recovery");
    expect((await h.a.balance(token)).availableKnown).toBe(70n);
    expect(await h.a.getFundsStatus(token)).toMatchObject({
        spendableKnown: 70n,
        areFundsSpendable: true,
    });
    expect(await h.a.getScanStatus()).toMatchObject({
        maxScannedHeight: 16n,
        fullyScannedHeight: null,
        assetCompleteness: "unknown",
        isSynced: false,
    });
    await h.a.scanHistory(testDecryptor);
    expect(await h.a.getScanStatus()).toMatchObject({
        maxScannedHeight: 16n,
        fullyScannedHeight: 16n,
        isSynced: true,
    });
});

it("checks newly found historical notes at the known chain head even while the indexer lags", async () => {
    const h = await sharedHarness();
    h.reader.getLatestBlockNumber = async () => 18n;
    h.spent();
    await h.history.synchronize({ pageSize: 1 });
    await h.a.scanHistory(testDecryptor);
    expect(await h.a.getScanStatus()).toMatchObject({
        chainHeight: 18n,
        indexedHeight: 16n,
        fullyScannedHeight: 16n,
        isSynced: false,
        nextAction: "wait-for-indexer",
    });
    expect(await h.a.getFundsStatus(token)).toMatchObject({
        spendableKnown: 0n,
        areFundsSpendable: false,
    });
    expect(
        vi.mocked(h.reader.isSpent).mock.calls.every(([, , anchor]) => anchor.number === 18n)
    ).toBe(true);
});

it("does not clear pending Credit recovery when a caller requests an older snapshot", async () => {
    const h = await sharedHarness();
    await h.history.synchronize();
    await h.a.scanHistory(testDecryptor);
    await h.store.transaction(h.a.scope, (draft) => {
        draft.creditReplayFrom = 12n;
        draft.creditReplayThrough = { number: 15n, hash: hex(15n) };
        draft.creditReplayTarget = { number: 16n, hash: hex(16n) };
    });
    await h.a.scanHistory(testDecryptor, { toBlock: 14n });
    expect((await h.store.readSnapshot(h.a.scope)).creditReplayFrom).toBe(12n);
    await h.store.transaction(h.a.scope, (draft) => {
        draft.creditReplayThrough = { number: 12n, hash: hex(12n) };
    });
    await h.a.scanHistory(testDecryptor, { toBlock: 14n, pageSize: 1 });
    expect((await h.store.readSnapshot(h.a.scope)).creditReplayTarget?.number).toBe(16n);
    expect((await h.store.readSnapshot(h.a.scope)).creditReplayFrom).toBe(12n);
});

it("retains normal-sync authenticated memberships without querying their paths or spent state twice", async () => {
    const h = await sharedHarness();
    const nonce = vi.fn(async () => 0n);
    h.reader.getFundingNonce = nonce;
    const code = vi.spyOn(h.reader, "getCode");
    await h.a.synchronizeHistory({ toBlock: 16n, pageSize: 2 });
    expect(h.rpc.getMembership).toHaveBeenCalledTimes(1);
    const codeReads = code.mock.calls.length;
    await h.a.scanHistory(testDecryptor);
    expect(h.rpc.getMembership).toHaveBeenCalledTimes(1);
    expect(h.reader.isSpent).toHaveBeenCalledTimes(1);
    // Deployment code authenticated during this canonical public sync is reused privately.
    expect(code.mock.calls.slice(codeReads).map(([address]) => address)).toEqual([token]);
    expect(nonce).not.toHaveBeenCalled();
    expect((await h.store.readSnapshot(h.a.scope)).preparationSnapshot).toBeDefined();
});

it("deduplicates fixed-block state reads across a real multi-page account scan", async () => {
    const h = await sharedHarness();
    h.head(76n);
    await h.history.synchronize({ fromBlock: 12n, toBlock: 76n, pageSize: 1 });
    // Seed the Note before scanning the empty tail: every page must retain its spent check.
    await h.a.scanHistory(testDecryptor, { fromBlock: 12n, toBlock: 12n, pageSize: 1 });
    vi.mocked(h.reader.isSpent).mockClear();
    if (process.env.WALLET_PERF) {
        const original = vi.mocked(h.reader.isSpent).getMockImplementation()!;
        vi.mocked(h.reader.isSpent).mockImplementation(async (...args) => {
            await new Promise((resolve) => setTimeout(resolve, 10));
            return original(...args);
        });
    }
    const started = performance.now();
    await h.a.scanHistory(testDecryptor, { fromBlock: 12n, toBlock: 76n, pageSize: 1 });
    const elapsedMs = performance.now() - started;
    const calls = vi.mocked(h.reader.isSpent).mock.calls.length;
    if (process.env.WALLET_PERF)
        console.log(
            JSON.stringify({
                scenario: "warm-account-64-empty-pages",
                elapsedMs,
                spentRequests: calls,
            })
        );
    expect(calls).toBe(1);
    expect((await h.store.readSnapshot(h.a.scope)).discoveryThrough?.number).toBe(76n);
    // A new invocation must freshly observe a spend at the same height.
    h.spent();
    await h.a.scanHistory(testDecryptor, { fromBlock: 12n, toBlock: 76n });
    expect((await h.a.balance(token)).availableKnown).toBe(0n);
});

it("coalesces empty Credit replay checkpoints without advancing an interrupted private cursor", async () => {
    const h = await sharedHarness();
    h.head(76n);
    await h.history.synchronize({ fromBlock: 12n, toBlock: 76n, pageSize: 1 });
    await h.a.scanHistory(testDecryptor, { fromBlock: 12n, toBlock: 76n, pageSize: 1 });
    await h.store.transaction(h.a.scope, (draft) => {
        draft.creditReplayFrom = 13n;
        draft.creditReplayTarget = { number: 76n, hash: hex(76n) };
    });
    const transactions = vi.spyOn(h.store, "transaction");
    const replayStarted = performance.now();
    await h.a.scanHistory(testDecryptor, { fromBlock: 12n, toBlock: 76n, pageSize: 1 });
    if (process.env.WALLET_PERF)
        console.log(
            JSON.stringify({
                scenario: "empty-credit-replay-64-pages",
                elapsedMs: performance.now() - replayStarted,
                privateTransactions: transactions.mock.calls.length,
            })
        );
    expect(transactions).toHaveBeenCalledTimes(2);
    expect((await h.store.readSnapshot(h.a.scope)).creditReplayFrom).toBeUndefined();
    await h.store.transaction(h.a.scope, (draft) => {
        draft.creditReplayFrom = 13n;
        draft.creditReplayTarget = { number: 76n, hash: hex(76n) };
    });
    const pages = h.history.pages.bind(h.history);
    h.history.pages = async function* (...args) {
        let count = 0;
        for await (const page of pages(...args)) {
            if (++count === 3) throw Error("pause empty replay");
            yield page;
        }
    };
    await expect(
        h.a.scanHistory(testDecryptor, { fromBlock: 12n, toBlock: 76n, pageSize: 1 })
    ).rejects.toThrow("pause empty replay");
    const pending = await h.store.readSnapshot(h.a.scope);
    expect(pending.creditReplayFrom).toBe(13n);
    expect(pending.creditReplayThrough).toBeUndefined();
    h.history.pages = pages;
    await h.a.scanHistory(testDecryptor, { fromBlock: 12n, toBlock: 76n, pageSize: 1 });
    expect((await h.store.readSnapshot(h.a.scope)).creditReplayFrom).toBeUndefined();
});

it.each([false, true])(
    "keeps the Credit replay commit fence live with state refresh disabled (fork: %s)",
    async (fork) => {
        const h = await sharedHarness();
        await h.history.synchronize({ fromBlock: 12n, toBlock: 16n, pageSize: 1 });
        await h.a.scanHistory(testDecryptor);
        await h.store.transaction(h.a.scope, (draft) => {
            draft.creditReplayFrom = 13n;
            draft.creditReplayTarget = { number: 16n, hash: hex(16n) };
        });
        const before = await h.store.readSnapshot(h.a.scope);
        const pages = h.history.pages.bind(h.history);
        h.history.pages = async function* (...args) {
            for await (const page of pages(...args)) {
                // Change the live chain after discovery has completed, while public pages
                // still describe the old fork. Only the uncached commit fence can detect it.
                if (fork) h.fork(16n);
                yield page;
            }
        };
        const replay = h.a.scanHistory(testDecryptor, { pageSize: 1, refreshState: false });
        if (fork) {
            await expect(replay).rejects.toThrow(
                "canonical history changed during Credit recovery"
            );
            const after = await h.store.readSnapshot(h.a.scope);
            expect(after.creditReplayFrom).toBe(13n);
            expect(after.creditReplayThrough).toBeUndefined();
            expect(after.revision).toBe(before.revision);
            expect(after.credits).toEqual(before.credits);
        } else {
            await replay;
            expect((await h.store.readSnapshot(h.a.scope)).creditReplayFrom).toBeUndefined();
        }
    }
);

it.each([12n, 13n])(
    "refreshes identical grant IDs for each owner and token from page12 at observation%s",
    async (observationNumber) => {
        const h = await harness();
        const viewing = new ViewingCapability(
            ownerHex(BigInt(vectors.owner.ownerAddress)),
            vectors.owner.viewingPrivateKey as Hex
        );
        const state = await viewing.decryptCredit(vectors.credit.ownerCiphertext as Hex, {
            ...context,
            protocolAddress: BigInt(context.protocolAddress),
            tokenAddress: BigInt(token),
            outputCommitment: vectors.credit.commitment as Hex,
            role: "owner",
        });
        const otherOwner = "0x1111111111111111111111111111111111111111" as Hex;
        const otherToken = "0x2222222222222222222222222222222222222222" as Hex;
        await h.store.transaction(h.session.scope, (draft) => {
            for (const [index, owner, asset] of [
                [1n, state.note.ownerWalletIdentity, token],
                [2n, otherOwner, token],
                [3n, state.note.ownerWalletIdentity, otherToken],
            ] as const) {
                const commitment = hex(index + 1000n);
                draft.credits[commitment + ":spender"] = {
                    commitment,
                    role: "spender",
                    treeId: 1n,
                    leafIndex: Number(index),
                    blockNumber: 12n,
                    blockHash: block().hash,
                    state: {
                        ...state,
                        note: {
                            ...state.note,
                            ownerWalletIdentity: owner,
                            spenderWalletIdentity: h.session.scope.ownerAddress,
                            tokenAddress: BigInt(asset),
                        },
                    },
                    spent: "unspent",
                };
            }
        });
        h.reader.getCreditStatus = vi.fn(async (_context, owner, asset, grantId, anchor) => {
            expect(grantId).toBe(state.note.grantId);
            expect(anchor).toEqual(block(observationNumber));
            return owner === otherOwner ? 2 : asset === otherToken ? 0 : 1;
        });
        await h.updater.applyUpdates(
            { ...h.batch, transactionHashes: [] },
            { observationBlock: block(observationNumber) }
        );
        const credits = Object.values((await h.store.readSnapshot(h.session.scope)).credits);
        credits.sort((a, b) => a.leafIndex - b.leafIndex);
        expect(credits.map((credit) => credit.grantStatus)).toEqual([1, 2, 0]);
        expect(credits.map((credit) => credit.revoked)).toEqual([false, true, false]);
        expect(credits.map((credit) => credit.checkedThrough)).toEqual(
            Array(3).fill({ number: observationNumber, hash: hex(observationNumber) })
        );
        expect(h.reader.getCreditStatus).toHaveBeenCalledTimes(3);
    }
);

it("deduplicates Credit roles and scoped grant statuses per refresh with at most four concurrent reads", async () => {
    const h = await harness();
    const credit = await new ViewingCapability(
        ownerHex(BigInt(vectors.owner.ownerAddress)),
        vectors.owner.viewingPrivateKey as Hex
    ).decryptCredit(vectors.credit.ownerCiphertext as Hex, {
        ...context,
        protocolAddress: BigInt(context.protocolAddress),
        tokenAddress: BigInt(token),
        outputCommitment: vectors.credit.commitment as Hex,
        role: "owner",
    });
    await h.store.transaction(h.session.scope, (draft) => {
        for (let word = 0; word < 8; word++)
            for (const role of ["owner", "spender"] as const) {
                const commitment = hex(BigInt(1000 + word));
                draft.credits[commitment + ":" + role] = {
                    state: {
                        ...credit,
                        note: {
                            ...credit.note,
                            spenderWalletIdentity: credit.note.ownerWalletIdentity,
                            grantId: BigInt(word + 1),
                        },
                    },
                    commitment,
                    role,
                    treeId: 1n,
                    leafIndex: word,
                    blockNumber: 12n,
                    blockHash: block().hash,
                    spent: word === 0 ? "spent" : "unspent",
                };
            }
    });
    let active = 0,
        maximum = 0,
        revoked = false;
    const bitmap = vi.fn(async () => {
        maximum = Math.max(maximum, ++active);
        await new Promise((resolve) => setTimeout(resolve, 1));
        active--;
        return revoked ? (2 as const) : (1 as const);
    });
    h.reader.getCreditStatus = bitmap;
    h.spent();
    const empty = { ...h.batch, transactionHashes: [] };
    await h.updater.applyUpdates(empty);
    expect(bitmap).toHaveBeenCalledTimes(8);
    expect(maximum).toBe(4);
    expect(vi.mocked(h.reader.isSpent).mock.calls.at(-1)![1]).toHaveLength(8);
    revoked = true;
    await h.updater.applyUpdates(empty);
    expect(bitmap).toHaveBeenCalledTimes(16);
    expect(
        Object.values((await h.store.readSnapshot(h.session.scope)).credits).every(
            (record) => record.revoked
        )
    ).toBe(true);
});

it("fails closed when known Credit inventory has no grant status reader", async () => {
    const h = await harness();
    const credit = await new ViewingCapability(
        ownerHex(BigInt(vectors.owner.ownerAddress)),
        vectors.owner.viewingPrivateKey as Hex
    ).decryptCredit(vectors.credit.ownerCiphertext as Hex, {
        ...context,
        protocolAddress: BigInt(context.protocolAddress),
        tokenAddress: BigInt(token),
        outputCommitment: vectors.credit.commitment as Hex,
        role: "owner",
    });
    await h.store.transaction(h.session.scope, (draft) => {
        draft.credits[vectors.credit.commitment + ":owner"] = {
            state: credit,
            commitment: vectors.credit.commitment as Hex,
            role: "owner",
            treeId: 1n,
            leafIndex: 0,
            blockNumber: 12n,
            blockHash: block().hash,
            spent: "unspent",
        };
    });
    delete h.reader.getCreditStatus;
    const before = await h.store.readSnapshot(h.session.scope);
    await expect(h.updater.applyUpdates({ ...h.batch, transactionHashes: [] })).rejects.toThrow(
        /grant status reader/
    );
    expect(await h.store.readSnapshot(h.session.scope)).toEqual(before);
});

it("keeps actual nullifier RPC concurrency at four across multiple vector chunks", async () => {
    const h = await harness();
    await h.updater.applyUpdates(h.batch);
    const seed = Object.values((await h.store.readSnapshot(h.session.scope)).notes)[0]!;
    const notes: (typeof seed)[] = [];
    for (let index = 0; index < 256; index++) {
        const note = { ...seed.note, nonce: BigInt(1000 + index) };
        const commitment = await computeNoteCommitment(
            note.chainId,
            note.protocolAddress,
            await computeNoteIdentity(BigInt(note.ownerAddress), note.nonce),
            note.tokenAddress,
            note.amount
        );
        notes.push({ ...seed, commitment, note });
    }
    await h.store.transaction(h.session.scope, (draft) => {
        for (const note of notes) draft.notes[note.commitment] = note;
    });
    const { EthersChainReader } = await import("@invisi-labs/sdk/ethers");
    const abi = new Interface(invisiCoreAbi);
    let active = 0,
        peak = 0,
        calls = 0;
    const reader = new EthersChainReader({
        getNetwork: async () => ({ chainId: context.chainId }),
        getBlock: async () => block(),
        call: async () => {
            calls++;
            peak = Math.max(peak, ++active);
            await new Promise((resolve) => setTimeout(resolve, 1));
            active--;
            return abi.encodeFunctionResult("isNullifierSpent", [false]);
        },
    } as unknown as import("ethers").Provider);
    h.reader.isSpent = reader.isSpent.bind(reader);
    await h.updater.applyUpdates({ ...h.batch, transactionHashes: [] });
    expect(calls).toBe(257);
    expect(peak).toBe(4);
    expect(
        Object.values((await h.store.readSnapshot(h.session.scope)).notes).every(
            (note) => note.spent === "unspent"
        )
    ).toBe(true);
});

it("validates inventory-only deployment at the newer observation when discovery targets an older block", async () => {
    const h = await sharedHarness();
    await h.history.synchronize({ toBlock: 16n, pageSize: 1 });
    const before = await h.store.readSnapshot(h.a.scope);
    const code = vi
        .spyOn(h.reader, "getCode")
        .mockImplementation(async (_address, anchor) => (anchor?.number === 16n ? "0x02" : "0x01"));
    await expect(
        h.a.scanHistory(testDecryptor, { toBlock: 14n, pageSize: 1, inventoryOnly: true })
    ).rejects.toThrow(/code profile/);
    expect(code.mock.calls.filter(([, anchor]) => anchor?.number === 16n)).toHaveLength(1);
    expect(await h.store.readSnapshot(h.a.scope)).toEqual(before);
    code.mockClear().mockResolvedValue("0x01");
    await h.a.scanHistory(testDecryptor, { toBlock: 14n, pageSize: 1, inventoryOnly: true });
    expect(code.mock.calls.filter(([, anchor]) => anchor?.number === 16n)).toHaveLength(1);
    expect((await h.store.readSnapshot(h.a.scope)).observedThrough?.number).toBe(16n);
});

it("discovers a local Note through clipped compact history and resumes only the missing suffix", async () => {
    const h = await sharedHarness();
    h.head(1_000_020n);
    const f = compactFixture(h.options.protocol, h.reader, h.rpc, [h.receipt], 1_000_017n);
    const session = new WalletSession(
        sessionOptions({ ...h.options, protocolRpc: f.protocolRpc, publicHistory: f.history })
    );
    const pending = await session.refresh();
    expect(pending.block.number).toBe(1_000_017n);
    expect(h.reader.getReceipt).not.toHaveBeenCalled();
    expect(h.rpc.getMembership).not.toHaveBeenCalled();
    await pending.decrypt(testDecryptor);
    expect(f.requests).toEqual([
        { fromBlock: 21, toBlock: 1_000_020, direction: "backward" },
        { fromBlock: 12, toBlock: 20, direction: "backward" },
    ]);
    expect(vi.mocked(h.reader.getBlock).mock.calls.length).toBeLessThan(60);
    expect(h.rpc.getMembership).toHaveBeenCalledTimes(1);
    expect(h.rpc.getNoteUpdates).not.toHaveBeenCalled();
    expect(h.reader.getReceipt).not.toHaveBeenCalled();
    expect((await session.balance(token)).availableKnown).toBe(70n);
    expect(await session.getScanStatus()).toMatchObject({
        fullyScannedHeight: 1_000_017n,
        finalizedHeight: null,
        chainHeight: 1_000_020n,
        indexedHeight: 1_000_020n,
        isSynced: false,
        nextAction: "update-head",
        unscannedRanges: [{ fromBlock: 1_000_018n, toBlock: 1_000_020n }],
        suggestedScanRanges: [{ fromBlock: 1_000_018n, toBlock: 1_000_020n, direction: "forward" }],
        progress: {
            recent: { ratio: 0.9999, toBlock: 1_000_020n },
            recovery: { ratio: 1 },
            overall: { ratio: 0.9999, toBlock: 1_000_020n },
        },
    });
    f.finalize(1_000_020n);
    h.spent();
    await refreshSession(session, {});
    expect(f.requests.at(-1)).toEqual({
        fromBlock: 1_000_018,
        toBlock: 1_000_020,
        direction: "forward",
    });
    expect((await session.getScanStatus()).isSynced).toBe(true);
    expect((await session.balance(token)).availableKnown).toBe(0n);
    expect((await h.history.snapshot()).coverage).toEqual([]);
    expect((await h.a.getScanStatus()).invalidated).toBe(true);
});
it("never credits a compact delivery or advances private coverage on invalid membership", async () => {
    const h = await sharedHarness();
    const f = compactFixture(h.options.protocol, h.reader, h.rpc, [h.receipt], 16n);
    const session = new WalletSession(
        sessionOptions({ ...h.options, protocolRpc: f.protocolRpc, publicHistory: f.history })
    );
    h.rpc.getMembership.mockResolvedValueOnce({
        ...h.membership,
        block: block(16n),
        leaf: hex(4n),
    });
    const pending = await session.refresh();
    await expect(pending.decrypt(testDecryptor)).rejects.toThrow(/membership/);
    expect((await session.getScanStatus()).fullyScannedHeight).toBeNull();
    expect((await h.store.readSnapshot(session.scope)).notes).toEqual({});
    expect((await f.history.snapshot()).through?.number).toBe(16n);
    await pending.decrypt(testDecryptor);
    expect((await session.balance(token)).availableKnown).toBe(70n);
    h.fork(15n);
    await f.history.validateCanonical();
    expect(await session.getScanStatus()).toMatchObject({ invalidated: false, isSynced: false });
    expect((await session.balance(token)).availableKnown).toBeNull();
});

it("continues private recovery behind an clipped recent interval", async () => {
    const h = await sharedHarness();
    const f = compactFixture(h.options.protocol, h.reader, h.rpc, [h.receipt], 15n);
    const session = new WalletSession(
        sessionOptions({ ...h.options, protocolRpc: f.protocolRpc, publicHistory: f.history })
    );
    await refreshSession(session, { fromBlock: 14n, toBlock: 15n });
    expect(await session.getScanStatus()).toMatchObject({
        finalizedHeight: null,
        isSynced: false,
        nextAction: "update-head",
    });
    await refreshSession(session, {});
    expect(f.requests).toEqual([
        { fromBlock: 14, toBlock: 15, direction: "backward" },
        { fromBlock: 16, toBlock: 16, direction: "forward" },
        { fromBlock: 12, toBlock: 13, direction: "backward" },
    ]);
    expect((await session.balance(token)).availableKnown).toBe(70n);
    expect(await session.getScanStatus()).toMatchObject({
        fullyScannedHeight: 15n,
        finalizedHeight: null,
        isSynced: false,
        unscannedRanges: [{ fromBlock: 16n, toBlock: 16n }],
    });
    f.finalize(16n);
    await refreshSession(session, {});
    expect((await session.getScanStatus()).isSynced).toBe(true);
});

it.each(["refresh", "scanHistory"] as const)(
    "caps automatic %s at the indexed and known heads on forward updates",
    async (mode) => {
        const h = await sharedHarness();
        let latest = 16n;
        h.reader.getLatestBlockNumber = async () => latest;
        vi.mocked(h.reader.getBlock).mockImplementation(async (n) => {
            if (n > latest) throw Error("future header read");
            return block(n);
        });
        const f = compactFixture(h.options.protocol, h.reader, h.rpc, [h.receipt], 16n);
        const session = new WalletSession(
            sessionOptions({ ...h.options, protocolRpc: f.protocolRpc, publicHistory: f.history })
        );
        await refreshSession(session, { toBlock: 13n });
        const sync = (fromBlock: bigint) =>
            mode === "refresh"
                ? refreshSession(session, { fromBlock, toBlock: 2_000_000n })
                : session.scanHistory(testDecryptor, { fromBlock, toBlock: 2_000_000n });
        h.head(15n);
        expect((await sync(14n)).block.number).toBe(15n);
        expect(await session.getScanStatus()).toMatchObject({
            fullyScannedHeight: 15n,
            indexedHeight: 16n,
            chainHeight: 16n,
            finalizedHeight: null,
            isSynced: false,
            unscannedRanges: [{ fromBlock: 16n, toBlock: 16n }],
        });
        h.head(19n);
        expect((await sync(16n)).block.number).toBe(16n);
        await expect(sync(17n)).rejects.toThrow(/pending indexing/);
        expect((await f.history.snapshot()).through?.number).toBe(16n);
        expect((await session.getScanStatus()).fullyScannedHeight).toBe(16n);
        latest = 19n;
        f.finalize(18n);
        await sync(17n);
        expect(await session.getScanStatus()).toMatchObject({
            fullyScannedHeight: 18n,
            indexedHeight: 19n,
            finalizedHeight: null,
            isSynced: false,
            unscannedRanges: [{ fromBlock: 19n, toBlock: 19n }],
        });
        expect(f.requests).toEqual([
            { fromBlock: 12, toBlock: 13, direction: "backward" },
            { fromBlock: 14, toBlock: 15, direction: "forward" },
            { fromBlock: 16, toBlock: 16, direction: "forward" },
            { fromBlock: 17, toBlock: 19, direction: "forward" },
        ]);
    }
);

it("authenticates owned notes and preparation at a compact tip behind the RPC index", async () => {
    const h = await sharedHarness();
    h.reader.getLatestBlockNumber = async () => 15n;
    h.reader.getFundingNonce = async () => 0n;
    vi.mocked(h.reader.getBlock).mockImplementation(async (n) => {
        if (n > 15n) throw Error("future header read");
        return block(n);
    });
    const methods: string[] = [];
    const anchor = { treeId: 1, leafCount: 1, root: h.membership.root, block: block(12n) };
    const f = compactFixture(h.options.protocol, h.reader, h.rpc, [h.receipt], 15n, (method) => {
        methods.push(method);
        if (method === "invisi_getStatus")
            return {
                apiVersion: "v1",
                protocolVersion: "1",
                deployment: h.options.protocol.deployment,
                indexedHead: block(19n),
            };
        if (method === "invisi_getRoots")
            return [{ ...anchor, block: block(19n), leafCount: 2, root: hex(42n) }, anchor];
        if (method === "invisi_getMembership")
            return {
                anchor,
                leafIndex: 0,
                commitment: h.membership.leaf,
                siblings: h.membership.path.map(hex),
            };
        throw Error("unexpected request");
    });
    const session = new WalletSession(
        sessionOptions({ ...h.options, protocolRpc: f.protocolRpc, publicHistory: f.history })
    );
    await refreshSession(session, { toBlock: 20n });
    expect((await session.balance(token)).availableKnown).toBe(70n);
    expect((await h.store.readSnapshot(session.scope)).preparationSnapshot?.block.number).toBe(15n);
    expect(methods.filter((m) => m === "invisi_getMembership")).toHaveLength(1);
    // A subsequent preparation batch without retained paths must stay bounded, too.
    await h.store.transaction(session.scope, (draft) => {
        delete draft.preparationSnapshot;
    });
    await refreshSession(session, { toBlock: 20n });
    expect(methods.filter((m) => m === "invisi_getMembership")).toHaveLength(2);
    expect((await h.store.readSnapshot(session.scope)).preparationSnapshot?.block.number).toBe(15n);
    expect((await session.getScanStatus()).fullyScannedHeight).toBe(15n);
    expect(vi.mocked(h.reader.getBlock).mock.calls.every(([n]) => n <= 15n)).toBe(true);
    expect(h.reader.getReceipt).not.toHaveBeenCalled();
    await expect(
        f.protocolRpc.getMembership(
            context,
            { treeId: 1n, leafIndex: 0, commitment: h.membership.leaf },
            block(15n)
        )
    ).rejects.toThrow(/future header/);
});

async function compactAccount(through = 16n) {
    const h = await sharedHarness();
    const f = compactFixture(h.options.protocol, h.reader, h.rpc, [h.receipt], through);
    const session = new WalletSession(
        sessionOptions({ ...h.options, protocolRpc: f.protocolRpc, publicHistory: f.history })
    );
    return { h, f, session };
}

it.each(["refresh", "scanHistory"] as const)(
    "keeps polling from the last covered wallet checkpoint after reopen via %s",
    async (mode) => {
        const { h, f, session } = await compactAccount(15n);
        await refreshSession(session, { toBlock: 15n });
        expect(await session.getScanStatus()).toMatchObject({
            isSynced: false,
            finalizedHeight: null,
            nextAction: "update-head",
        });
        await h.store.transaction(session.scope, (draft) => {
            draft.operations.pending = {
                id: "pending",
                status: "uncertain",
                inputs: [vectors.note.commitment],
                payload: { externalized: true },
            };
            draft.reservations[vectors.note.commitment] = "pending";
        });
        // Lose the entire public cache, preserving only durable account records.
        const recovered = compactFixture(h.options.protocol, h.reader, h.rpc, [h.receipt], 15n);
        const open = () =>
            new WalletSession(
                sessionOptions({
                    ...h.options,
                    protocolRpc: recovered.protocolRpc,
                    publicHistory: new PublicHistory({
                        ...recovered.history.options,
                        source: "compact",
                    }),
                })
            );
        const sync = async (wallet: WalletSession) => {
            if (mode === "refresh") await refreshSession(wallet, {});
            else await wallet.scanHistory(testDecryptor);
        };
        const reopened = open();
        await sync(reopened);
        expect(await reopened.getScanStatus()).toMatchObject({
            isSynced: false,
            fullyScannedHeight: 15n,
            indexedHeight: 16n,
            finalizedHeight: null,
            publicThrough: null,
            unscannedRanges: [{ fromBlock: 16n, toBlock: 16n }],
        });
        expect((await recovered.history.snapshot()).coverage).toEqual([]);
        h.head(19n);
        const again = open();
        expect((await again.getScanStatus()).finalizedHeight).toBeNull();
        await sync(again);
        expect(await again.getScanStatus()).toMatchObject({
            isSynced: false,
            finalizedHeight: null,
            indexedHeight: 19n,
            progress: { overall: { toBlock: 19n, ratio: 0.5 } },
        });
        expect((await h.store.readSnapshot(again.scope)).observedThrough?.number).toBe(19n);
        recovered.finalize(18n);
        await sync(again);
        expect(await again.getScanStatus()).toMatchObject({
            isSynced: false,
            finalizedHeight: null,
            indexedHeight: 19n,
            fullyScannedHeight: 18n,
            unscannedRanges: [{ fromBlock: 19n, toBlock: 19n }],
        });
        expect(recovered.requests).toEqual([
            { fromBlock: 16, toBlock: 16, direction: "forward" },
            { fromBlock: 16, toBlock: 19, direction: "forward" },
            { fromBlock: 16, toBlock: 19, direction: "forward" },
        ]);
        const final = await h.store.readSnapshot(again.scope);
        expect(final.reservations[vectors.note.commitment]).toBe("pending");
        expect(final.operations.pending?.status).toBe("uncertain");
        expect((await again.getFundsStatus(token)).reservedKnown).toBe(70n);
        expect(h.reader.getReceipt).not.toHaveBeenCalled();
        expect(f.requests).toHaveLength(1);
    }
);

it("rechecks a newer private checkpoint above stale public metadata after restore", async () => {
    const { h, session } = await compactAccount(15n);
    await refreshSession(session, {});
    const old = compactFixture(h.options.protocol, h.reader, h.rpc, [h.receipt], 13n);
    await old.history.synchronize();
    old.finalize(15n);
    const reopened = new WalletSession(
        sessionOptions({
            ...h.options,
            protocolRpc: old.protocolRpc,
            publicHistory: old.history,
        })
    );
    expect(await reopened.getScanStatus()).toMatchObject({
        finalizedHeight: null,
        isSynced: false,
        fullyScannedHeight: 15n,
    });
    await refreshSession(reopened, {});
    expect(await reopened.getScanStatus()).toMatchObject({
        finalizedHeight: null,
        isSynced: false,
        publicThrough: { number: 13n },
    });
    expect(old.requests.at(-1)).toEqual({ fromBlock: 16, toBlock: 16, direction: "forward" });
    expect(old.requests).toHaveLength(2);
});

it("continues older account gaps after the reverse scan reaches a clipped endpoint", async () => {
    const { f, session } = await compactAccount(15n);
    await refreshSession(session, { fromBlock: 14n });
    expect(await session.getScanStatus()).toMatchObject({
        finalizedHeight: null,
        isSynced: false,
        nextAction: "update-head",
        progress: { recent: { ratio: 0.6666 }, recovery: { ratio: 0 } },
        suggestedScanRanges: [
            { fromBlock: 16n, toBlock: 16n, direction: "forward" },
            { fromBlock: 12n, toBlock: 13n, direction: "backward" },
        ],
    });
    await refreshSession(session, {});
    expect(f.requests).toEqual([
        { fromBlock: 14, toBlock: 16, direction: "backward" },
        { fromBlock: 16, toBlock: 16, direction: "forward" },
        { fromBlock: 12, toBlock: 13, direction: "backward" },
    ]);
    expect(await session.getScanStatus()).toMatchObject({
        finalizedHeight: null,
        isSynced: false,
        nextAction: "update-head",
        unscannedRanges: [{ fromBlock: 16n, toBlock: 16n }],
    });
});

it("refreshes only known inputs at a chain head above the compact index, without discovery", async () => {
    const { h, f, session } = await compactAccount(15n);
    h.head(15n);
    h.reader.getLatestBlockNumber = async () => 16n;
    h.reader.getFundingNonce = async () => 0n;
    await refreshSession(session, {});
    const before = await h.store.readSnapshot(session.scope);
    expect(before.discoveryThrough?.number).toBe(15n);
    expect(before.preparationSnapshot?.block.number).toBe(16n);
    await session.refreshState({ inventoryOnly: true });
    expect((await h.store.readSnapshot(session.scope)).preparationSnapshot).toBeUndefined();
    await session.refreshState();
    expect((await h.store.readSnapshot(session.scope)).preparationSnapshot?.block.number).toBe(16n);
    h.spent();
    const noDecryption = vi.fn(async () => {
        throw Error("unexpected decryption");
    });
    const result = await session.scanHistory(
        { decryptNote: noDecryption, decryptCredit: noDecryption },
        { fromBlock: 18n, toBlock: 17n, inventoryOnly: true }
    );
    expect(noDecryption).not.toHaveBeenCalled();
    expect(result.block.number).toBe(17n);
    expect((await session.balance(token)).availableKnown).toBe(0n);
    const after = await h.store.readSnapshot(session.scope);
    expect(after.observedThrough?.number).toBe(17n);
    expect(after.discoveryRanges).toEqual(before.discoveryRanges);
    expect(f.requests).toHaveLength(1);
    await expect(
        session.scanHistory(testDecryptor, { fromBlock: 19n, toBlock: 17n })
    ).rejects.toThrow(/range/);
    await expect(
        session.scanHistory(testDecryptor, { fromBlock: 18n, toBlock: 17n, reset: true })
    ).rejects.toThrow(/deployment/);
});

it("never downgrades receipt discovery after a compact state-only observation", async () => {
    const { h, session } = await compactAccount();
    await refreshSession(h.a, {});
    const before = await h.store.readSnapshot(h.a.scope);
    await session.scanHistory(testDecryptor, { fromBlock: 17n, toBlock: 16n, inventoryOnly: true });
    const after = await h.store.readSnapshot(h.a.scope);
    expect(after.compactHistory).toBeUndefined();
    expect(after.discoveryRanges).toEqual(before.discoveryRanges);
    expect((await h.a.getScanStatus()).invalidated).toBe(false);
});

it.each(["refresh", "scanHistory"] as const)(
    "returns only completed forward coverage from %s",
    async (mode) => {
        const { h, f, session } = await compactAccount(15n);
        await refreshSession(session, { toBlock: 13n });
        const range = { fromBlock: 14n, toBlock: 16n };
        const pending = mode === "refresh" ? await session.refresh(range) : undefined;
        if (pending) expect(pending.block).toEqual(block(15n));
        const result = pending
            ? await pending.decrypt(testDecryptor)
            : await session.scanHistory(testDecryptor, range);
        expect(result.block).toEqual(block(15n));
        expect((await h.store.readSnapshot(session.scope)).observedThrough?.number).toBe(16n);
        expect(await session.getScanStatus()).toMatchObject({
            isSynced: false,
            finalizedHeight: null,
            unscannedRanges: [{ fromBlock: 16n, toBlock: 16n }],
        });
        f.finalize(16n);
        await refreshSession(session, { fromBlock: result.block.number + 1n });
        expect(f.requests.at(-1)).toEqual({ fromBlock: 16, toBlock: 16, direction: "forward" });
        expect((await session.getScanStatus()).isSynced).toBe(true);
    }
);

it("keeps a forward continuation after staging a short cached prefix", async () => {
    const { f, session } = await compactAccount(15n);
    await refreshSession(session, { toBlock: 13n });
    await f.history.synchronize({ fromBlock: 14n, toBlock: 14n });
    const pending = await session.refresh({ fromBlock: 14n, toBlock: 16n });
    expect(pending.block).toEqual(block(14n));
    expect((await pending.decrypt(testDecryptor)).block).toEqual(block(15n));
    expect(f.requests.at(-1)).toEqual({ fromBlock: 15, toBlock: 16, direction: "forward" });
});

it("does not commit a state refresh when the requested compact interval is unindexed", async () => {
    const { h, f, session } = await compactAccount(11n);
    const before = await h.store.readSnapshot(session.scope);
    for (const reset of [false, true]) {
        const range = { fromBlock: 12n, toBlock: 16n, reset };
        await expect(session.scanHistory(testDecryptor, range)).rejects.toThrow(/pending indexing/);
        await expect(session.refresh(range)).rejects.toThrow(/pending indexing/);
        expect(await h.store.readSnapshot(session.scope)).toEqual(before);
        expect((await f.history.snapshot()).coverage).toEqual([]);
        expect(await session.getScanStatus()).toMatchObject({
            isSynced: false,
            finalizedHeight: null,
            scanComplete: false,
        });
    }
    f.finalize(12n);
    const result = await session.scanHistory(testDecryptor, { fromBlock: 12n, toBlock: 16n });
    expect(result.block.number).toBe(12n);
    expect((await session.balance(token)).availableKnown).toBe(70n);
});

it.each(["receipt", "compact"] as const)(
    "detaches %s range and reset options before queueing",
    async (source) => {
        const { h, session: compact } = await compactAccount();
        const session = source === "compact" ? compact : h.a;
        await refreshSession(session, { toBlock: 13n });
        const options = {
            fromBlock: 14n,
            toBlock: 16n,
            reset: false,
            onProgress: vi.fn(({ phase }: { phase: string }) => {
                if (phase === "download") options.reset = true;
            }),
        };
        await session.scanHistory(testDecryptor, options);
        expect(options.reset).toBe(true);
        expect((await session.balance(token)).availableKnown).toBe(70n);
        expect((await session.getScanStatus()).fullyScannedHeight).toBe(16n);
        h.head(17n);
        options.reset = false;
        const scan = session.scanHistory(testDecryptor, options);
        options.reset = true;
        options.toBlock = 17n;
        expect((await scan).block.number).toBe(16n);
        options.reset = false;
        options.toBlock = 16n;
        const preparing = session.refresh(options);
        options.reset = true;
        expect((await (await preparing).decrypt(testDecryptor)).block.number).toBe(16n);
        expect((await session.balance(token)).availableKnown).toBe(70n);
    }
);

it("keeps an externalized input reserved across a compact rebuild, cursor expiration and delayed recognition", async () => {
    const { h, f, session } = await compactAccount();
    await refreshSession(session, {});
    await h.store.transaction(session.scope, (draft) => {
        draft.operations.active = {
            id: "active",
            status: "uncertain",
            inputs: [vectors.note.commitment],
            payload: { externalized: true },
        };
        draft.reservations[vectors.note.commitment] = "active";
    });
    // The recent page commits before the cursor fails. Only the lower gap
    // containing the original input can be downloaded again.
    await f.history.pruneBefore(17n);
    const pages = vi
        .spyOn(f.client, "getEvents")
        .mockResolvedValueOnce({
            compactVersion: 1,
            ...context,
            direction: "backward",
            covered: { from: 13n, through: 16n, endHash: hex(16n) },
            nextCursor: "expired",
            blocks: [],
        })
        .mockRejectedValueOnce(new ProtocolRpcError("expired", "rpc", -32102));
    await session.scanHistory(
        {
            decryptNote: async () => ({ status: "authentication-failed" as const }),
            decryptCredit: testDecryptor.decryptCredit,
        },
        { reset: true }
    );
    expect(pages.mock.calls.map(([, request]) => request)).toEqual([
        { fromBlock: 12n, toBlock: 16n, direction: "backward" },
        { fromBlock: 12n, toBlock: 16n, direction: "backward", cursor: "expired" },
        { fromBlock: 16n, toBlock: 16n, direction: "backward", blockHash: hex(16n) },
        { fromBlock: 12n, toBlock: 12n, direction: "backward" },
    ]);
    expect(await session.getScanStatus()).toMatchObject({
        unresolvedCount: 1,
        fullyScannedHeight: 16n,
        unscannedRanges: [],
    });
    await session.retryUnresolved(testDecryptor);
    await session.refreshState({ inventoryOnly: true });
    const after = await h.store.readSnapshot(session.scope);
    expect(after.operations.active?.status).toBe("reorged");
    expect(after.reservations[vectors.note.commitment]).toBe("active");
    expect(await session.getFundsStatus(token)).toMatchObject({
        spendableKnown: 0n,
        reservedKnown: 70n,
        areFundsSpendable: false,
    });
    expect((await session.balance(token)).availableKnown).toBe(0n);
    h.reader.getLatestBlockNumber = async () => 16n;
    h.reader.getFundingNonce = async () => 0n;
    await expect(
        session.prepareTransfer({
            tokenAddress: token,
            outputs: [],
            withdrawal: { to: h.b.scope.ownerAddress, amount: 1n },
        })
    ).rejects.toThrow(/insufficient/i);
    expect((await h.store.readSnapshot(session.scope)).operations).toEqual(after.operations);
});

it("uses a newer authenticated root for an old compact page without claiming later discovery", async () => {
    const { h, session } = await compactAccount();
    h.rpc.getMembership.mockImplementation(async (_, _input, anchor) => {
        if (anchor.number < 16n) throw Error("historical roots unavailable");
        return { ...h.membership, block: anchor };
    });
    const result = await refreshSession(session, { fromBlock: 12n, toBlock: 12n });
    expect(result.block.number).toBe(12n);
    expect((await session.getScanStatus()).fullyScannedHeight).toBe(12n);
    expect((await session.balance(token)).availableKnown).toBe(70n);
});

it.each(["refresh", "scanHistory"] as const)(
    "recovers only the reversible compact tail via %s and keeps archived payments reserved",
    async (mode) => {
        const h = await sharedHarness();
        const store = new MemoryWalletStore({ recentRecords: 0 });
        const f = compactFixture(h.options.protocol, h.reader, h.rpc, [h.receipt], 16n);
        let finalized = 14n;
        h.reader.getBlockByTag = async (tag) =>
            tag === "finalized" ? h.reader.getBlock(finalized) : null;
        const session = new WalletSession(
            sessionOptions({
                ...h.options,
                store,
                protocolRpc: f.protocolRpc,
                publicHistory: f.history,
            })
        );
        const sync = () =>
            mode === "refresh" ? refreshSession(session, {}) : session.scanHistory(testDecryptor);
        await sync();
        expect(await session.getScanStatus()).toMatchObject({
            indexedHeight: 16n,
            finalizedHeight: 14n,
            isSynced: true,
        });
        await store.transaction(session.scope, (draft) => {
            const original = draft.notes[vectors.note.commitment]!;
            original.spent = "spent";
            draft.notes[hex(101n)] = {
                ...original,
                commitment: hex(101n),
                leafIndex: 1,
                spent: "unspent",
                blockNumber: 15n,
                blockHash: hex(15n),
            };
            draft.operations.archived = {
                id: "archived",
                status: "confirmed",
                inputs: [vectors.note.commitment],
                confirmedAt: { number: 16n, hash: hex(16n) },
                transactionHash: hex(1001n),
                payload: { externalized: true },
            };
        });
        const before = await store.readSnapshot(session.scope);
        expect(before.notes[vectors.note.commitment]).toBeUndefined();
        expect(before.operations.archived).toBeUndefined();
        await f.history.pruneBefore(17n);
        // By the next poll native finality has already moved past the fork.
        h.fork(15n);
        finalized = 16n;
        await sync();
        expect(f.requests).toEqual([
            { fromBlock: 12, toBlock: 16, direction: "backward" },
            { fromBlock: 15, toBlock: 16, direction: "forward" },
        ]);
        const after = await store.readSnapshot(session.scope);
        expect(after.notes[hex(101n)]).toBeUndefined();
        expect(after.notes[vectors.note.commitment]).toMatchObject({
            spent: "unspent",
            checkedThrough: { number: 16n, hash: hex(1016n) },
        });
        expect(after.operations.archived).toMatchObject({
            status: "reorged",
            transactionHash: hex(1001n),
            payload: { externalized: true },
        });
        expect(after.operations.archived?.confirmedAt).toBeUndefined();
        expect(after.reservations[vectors.note.commitment]).toBe("archived");
        expect((await session.balance(token)).availableKnown).toBe(0n);
        expect(after.discoveryThrough?.hash).toBe(hex(1016n));
        expect((await f.history.snapshot()).verifiedFinalized?.hash).toBe(hex(1016n));
        expect(await session.getScanStatus()).toMatchObject({
            isSynced: true,
            finalizedHeight: 16n,
        });
        await sync();
        expect((await store.readSnapshot(session.scope)).operations).toEqual(after.operations);
        expect(h.reader.getReceipt).not.toHaveBeenCalled();
    }
);

it("keeps authenticated account history through transient header failures, lag and a conflicting stable hash", async () => {
    const { h, f, session } = await compactAccount();
    h.reader.getBlockByTag = async (tag) => (tag === "finalized" ? block(14n) : null);
    await refreshSession(session, {});
    const before = await h.store.readSnapshot(session.scope);
    vi.mocked(h.reader.getBlock).mockRejectedValueOnce(new Error("temporary header outage"));
    await expect(session.scanHistory(testDecryptor)).rejects.toThrow(/temporary/);
    expect(await h.store.readSnapshot(session.scope)).toEqual(before);
    h.head(13n);
    await session.synchronizeHistory({ fromBlock: 12n, toBlock: 13n });
    expect((await f.history.snapshot()).coverage?.at(-1)?.block.number).toBe(16n);
    expect(await session.getScanStatus()).toMatchObject({
        indexedHeight: 16n,
        fullyScannedHeight: 16n,
    });
    h.head(16n);
    h.fork(14n);
    await expect(session.refresh()).rejects.toThrow(/finalized checkpoint conflict/);
    expect(await h.store.readSnapshot(session.scope)).toEqual(before);
    expect((await f.history.snapshot()).generation).toBe(1);
});

it("retains every old gap across a compact fork and recovers it after the recent tail", async () => {
    const { h, f, session } = await compactAccount();
    h.reader.getBlockByTag = async (tag) => (tag === "finalized" ? block(14n) : null);
    await refreshSession(session, { fromBlock: 14n });
    await refreshSession(session, { fromBlock: 12n, toBlock: 12n });
    expect(await session.getScanStatus()).toMatchObject({
        indexedHeight: 16n,
        finalizedHeight: 14n,
        unscannedRanges: [{ fromBlock: 13n, toBlock: 13n }],
    });
    h.fork(15n);
    await session.scanHistory(testDecryptor);
    expect(f.requests.slice(-2)).toEqual([
        { fromBlock: 15, toBlock: 16, direction: "forward" },
        { fromBlock: 13, toBlock: 13, direction: "backward" },
    ]);
    expect((await session.getScanStatus()).isSynced).toBe(true);
    expect((await session.balance(token)).availableKnown).toBe(70n);
});

it.each([true, false])(
    "recovers from the wallet's own finalized anchor after cache loss (other account already synchronized: %s)",
    async (other) => {
        const { h, session } = await compactAccount();
        let finalized = 14n;
        h.reader.getBlockByTag = async (tag) =>
            tag === "finalized" ? h.reader.getBlock(finalized) : null;
        await refreshSession(session, {});
        expect((await h.store.readSnapshot(session.scope)).compactFinalized).toEqual({
            number: 14n,
            hash: hex(14n),
        });
        h.fork(15n);
        finalized = 16n;
        const replacement = compactFixture(h.options.protocol, h.reader, h.rpc, [h.receipt], 16n);
        if (other) {
            await replacement.history.synchronize();
            expect((await replacement.history.snapshot()).verifiedFinalized?.hash).toBe(hex(1016n));
        }
        const reopened = new WalletSession(
            sessionOptions({
                ...h.options,
                protocolRpc: replacement.protocolRpc,
                publicHistory: replacement.history,
            })
        );
        const pending = await reopened.refresh();
        expect((await h.store.readSnapshot(reopened.scope)).discoveryThrough).toEqual({
            number: 14n,
            hash: hex(14n),
        });
        await pending.decrypt(testDecryptor);
        const state = await h.store.readSnapshot(reopened.scope);
        expect(state.discoveryThrough).toMatchObject({ number: 16n, hash: hex(1016n) });
        expect(state.compactFinalized).toEqual({ number: 16n, hash: hex(1016n) });
        expect((await reopened.balance(token)).availableKnown).toBe(70n);
        expect(replacement.requests).toEqual(
            other
                ? [{ fromBlock: 12, toBlock: 16, direction: "backward" }]
                : [{ fromBlock: 15, toBlock: 16, direction: "forward" }]
        );
    }
);

it("does not clear unrelated account invalidation when compact history rewinds", async () => {
    const { h, session, f } = await compactAccount();
    await refreshSession(session, {});
    await h.store.transaction(session.scope, (draft) => {
        draft.invalidated = "manual integrity fence";
    });
    h.fork(15n);
    await f.history.validateCanonical();
    await expect(session.scanHistory(testDecryptor)).rejects.toThrow(/invalidated/);
    expect((await h.store.readSnapshot(session.scope)).invalidated).toBe("manual integrity fence");
});

it.each([
    ["unaffected", {}, "prepared"],
    ["orphaned", {}, "failed"],
    ["claimed", { claim: { stage: "authorization", token: "worker" } }, "reorged"],
    ["externalized", { externalized: true }, "reorged"],
    ["submitted", { broadcasterSubmissionId: "submitted" }, "reorged"],
] as const)(
    "protects reservations during compact rollback for a %s draft",
    async (kind, extra, expected) => {
        const { h, session } = await compactAccount();
        h.reader.getBlockByTag = async (tag) =>
            tag === "finalized" ? h.reader.getBlock(14n) : null;
        await refreshSession(session, {});
        const input = vectors.note.commitment;
        await h.store.transaction(session.scope, (draft) => {
            draft.operations.draft = {
                id: "draft",
                status: "prepared",
                inputs: [input],
                payload: {
                    plan: {
                        version: 1,
                        id: "draft",
                        preparedAt: block(kind === "unaffected" ? 14n : 15n),
                    },
                    generation: 0,
                    ...extra,
                },
            };
            draft.reservations[input] = "draft";
        });
        h.fork(15n);
        await refreshSession(session, {});
        const after = await h.store.readSnapshot(session.scope);
        expect(after.operations.draft?.status).toBe(expected);
        expect(after.reservations[input]).toBe(expected === "failed" ? undefined : "draft");
        expect(after.operations.draft?.payload).toMatchObject({
            ...extra,
            generation: expected === "failed" ? 1 : 0,
        });
        expect((await session.balance(token)).availableKnown).toBe(
            expected === "failed" ? 70n : 0n
        );
    }
);

it.each([14n, 16n])(
    "refreshes surviving Credits after a fork above compact finality at %s",
    async (finalized) => {
        const { h, session } = await compactAccount();
        h.reader.getLatestBlockNumber = async () => 18n;
        h.reader.getBlockByTag = async (tag) =>
            tag === "finalized" ? h.reader.getBlock(finalized) : null;
        await refreshSession(session, {});
        const commitment = vectors.credit.commitment as Hex;
        const parent = await new ViewingCapability(
            ownerHex(BigInt(vectors.owner.ownerAddress)),
            vectors.owner.viewingPrivateKey as Hex
        ).decryptCredit(vectors.credit.ownerCiphertext as Hex, {
            ...context,
            protocolAddress: BigInt(context.protocolAddress),
            tokenAddress: BigInt(token),
            outputCommitment: commitment,
            role: "owner",
        });
        const key = commitment + ":owner";
        await h.store.transaction(session.scope, (draft) => {
            draft.credits[key] = {
                commitment,
                role: "owner",
                treeId: 1n,
                leafIndex: 1,
                blockNumber: 12n,
                blockHash: hex(12n),
                state: parent,
                spent: "spent",
                checkedThrough: { number: 18n, hash: hex(18n) },
                grantStatus: 2,
                revoked: true,
            };
            if (finalized < 16n)
                draft.credits[hex(101n) + ":owner"] = {
                    ...draft.credits[key],
                    commitment: hex(101n),
                    leafIndex: 2,
                    blockNumber: 15n,
                    blockHash: hex(15n),
                    spent: "unspent",
                };
        });
        h.fork(finalized + 1n);
        await session.scanHistory(testDecryptor, { inventoryOnly: true });
        const after = await h.store.readSnapshot(session.scope);
        expect(after.credits[hex(101n) + ":owner"]).toBeUndefined();
        expect(after.credits[key]).toMatchObject({
            spent: "unspent",
            revoked: false,
            grantStatus: 1,
            checkedThrough: { number: 18n, hash: hex(1018n) },
        });
        expect(after.creditReplayFrom).toBeUndefined();
        expect((await session.getScanStatus()).isSynced).toBe(true);
    }
);

it("keeps the previous floor if the branch changes while polling a newer finalized tag", async () => {
    const { h, session, f } = await compactAccount();
    let finalized = 14n;
    h.reader.getBlockByTag = async (tag) =>
        tag === "finalized" ? h.reader.getBlock(finalized) : null;
    await session.synchronizeHistory();
    const getStatus = f.protocolRpc.getStatus;
    f.protocolRpc.getStatus = async () => {
        h.fork(15n);
        finalized = 16n;
        return getStatus(context);
    };
    await expect(session.synchronizeHistory()).rejects.toThrow(/history changed/);
    expect(await f.history.snapshot()).toMatchObject({
        generation: 2,
        through: { hash: hex(14n) },
        verifiedFinalized: { hash: hex(14n) },
    });
    await expect(session.synchronizeHistory()).resolves.toMatchObject({
        number: 16n,
        hash: hex(1016n),
    });
    expect((await f.history.snapshot()).verifiedFinalized?.hash).toBe(hex(1016n));
});

async function encryptedArchive() {
    const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as {
        DatabaseSync: new (path: string) => SQLiteConnection & { close(): void };
    };
    const dir = await mkdtemp(join(tmpdir(), "invisi-compact-"));
    let db: (SQLiteConnection & { close(): void }) | undefined;
    onTestFinished(async () => {
        db?.close();
        await rm(dir, { recursive: true, force: true });
    });
    const codec = await EncryptedWalletCodec.fromBytes(new Uint8Array(32).fill(8));
    return () => {
        db?.close();
        db = new DatabaseSync(join(dir, "account.sqlite"));
        return new SQLiteWalletStore(db, codec, { recentRecords: 0 });
    };
}

it.each(["online", "offline", "interrupted", "interrupted journal"] as const)(
    "restores an archived payment before the first %s reset batch on a replacement cache",
    async (mode) => {
        const h = await sharedHarness();
        const reconnect = mode.startsWith("interrupted") ? await encryptedArchive() : undefined;
        let store = reconnect?.() ?? new MemoryWalletStore({ recentRecords: 0 });
        const create = () => compactFixture(h.options.protocol, h.reader, h.rpc, [h.receipt], 16n);
        h.reader.getBlockByTag = async (tag) =>
            tag === "finalized" ? h.reader.getBlock(14n) : null;
        const open = (cache: ReturnType<typeof create>) =>
            new WalletSession(
                sessionOptions({
                    ...h.options,
                    store,
                    protocolRpc: cache.protocolRpc,
                    publicHistory: cache.history,
                })
            );
        const wallet = open(create());
        await refreshSession(wallet, {});
        const id = vectors.note.commitment;
        await store.transaction(wallet.scope, (draft) => {
            draft.notes[id]!.spent = "spent";
            draft.operations.paid = {
                id: "paid",
                status: "confirmed",
                inputs: [id],
                confirmedAt: { number: 16n, hash: hex(16n) },
                transactionHash: hex(990n),
                payload: { externalized: true },
            };
        });
        expect((await store.readSnapshot(wallet.scope)).operations.paid).toBeUndefined();
        h.fork(15n);
        const other = create();
        const reopened = open(other);
        if (mode === "interrupted journal") {
            await other.history.synchronize();
            const restore = store.restoreReorgedOperations.bind(store);
            vi.spyOn(store, "restoreReorgedOperations").mockImplementationOnce(async (...args) => {
                await restore(...args);
                throw Error("stopped after journal restoration");
            });
            await expect(reopened.scanHistory(testDecryptor, { reset: true })).rejects.toThrow(
                "stopped after journal restoration"
            );
            const partial = await store.readSnapshot(wallet.scope);
            expect(partial.invalidated).toBeTruthy();
            expect(partial.reservations[id]).toBe("paid");
        } else if (mode === "interrupted") {
            await other.history.synchronize({ fromBlock: 13n, toBlock: 16n });
            await other.history.synchronize({ fromBlock: 12n, toBlock: 12n });
            await expect(
                reopened.scanHistory(testDecryptor, { reset: true, offline: true })
            ).rejects.toThrow(/membership unavailable offline/);
            const partial = await store.readSnapshot(wallet.scope);
            expect(partial.discoveryRanges).toEqual([
                { fromBlock: 13n, block: { number: 16n, hash: hex(1016n) } },
            ]);
            expect(partial.recoveryBoundary).toBe(13n);
            expect(partial.operations.paid?.status).toBe("reorged");
            expect(partial.reservations[id]).toBe("paid");
        } else {
            await other.history.synchronize();
            const offline = mode === "offline";
            const ignore = {
                decryptNote: async () => ({ status: "authentication-failed" as const }),
                decryptCredit: testDecryptor.decryptCredit,
            };
            await reopened.scanHistory(offline ? ignore : testDecryptor, { reset: true, offline });
        }
        if (reconnect) store = reconnect();
        const resumed = open(other);
        await resumed.scanHistory(testDecryptor);
        if (mode === "offline") await resumed.retryUnresolved(testDecryptor);
        const state = await store.readSnapshot(wallet.scope);
        expect(state.reservations[id]).toBe("paid");
        expect(state.operations.paid).toMatchObject({
            status: "reorged",
            transactionHash: hex(990n),
        });
        expect(state.operations.paid?.confirmedAt).toBeUndefined();
        expect((await store.readRecords(wallet.scope, { kind: "operations" })).items).toMatchObject(
            [{ id: "paid", archived: false, canonical: "current", value: { status: "reorged" } }]
        );
        expect((await resumed.balance(token)).availableKnown).toBe(0n);
        expect((await resumed.getScanStatus()).isSynced).toBe(true);
    }
);

it.each([true, false])(
    "retains a payment reservation regardless of journal order, externalized first %s",
    async (priorFirst) => {
        const { h, session, f } = await compactAccount();
        h.reader.getBlockByTag = async (tag) =>
            tag === "finalized" ? h.reader.getBlock(14n) : null;
        await refreshSession(session, {});
        const input = vectors.note.commitment;
        await h.store.transaction(session.scope, (d) => {
            const prior = {
                id: "orig",
                status: "failed" as const,
                inputs: [input],
                transactionHash: hex(95n),
                payload: { externalized: true, generation: 0 },
            };
            const draft = {
                id: "draft",
                status: "prepared" as const,
                inputs: [input],
                payload: {
                    plan: { version: 1, id: "draft", preparedAt: block(16n) },
                    generation: 0,
                },
            };
            if (priorFirst) d.operations.orig = prior;
            d.operations.draft = draft;
            if (!priorFirst) d.operations.orig = prior;
            d.reservations[input] = "draft";
        });
        h.fork(15n);
        await refreshSession(session, {});
        const reopened = new WalletSession(
            sessionOptions({ ...h.options, protocolRpc: f.protocolRpc, publicHistory: f.history })
        );
        await reopened.scanHistory(testDecryptor);
        const after = await h.store.readSnapshot(session.scope);
        expect(after.operations.orig?.status).toBe("reorged");
        expect(after.operations.draft?.status).toBe("failed");
        expect(after.reservations[input]).toBe("orig");
        expect((await reopened.balance(token)).availableKnown).toBe(0n);
        expect((await reopened.getScanStatus()).isSynced).toBe(true);
    }
);

it.each([true, false])(
    "keeps an uncovered target on a lagging replica, cache replaced %s",
    async (evict) => {
        const { h, f, session } = await compactAccount(15n);
        h.reader.getLatestBlockNumber = async () => 16n;
        await refreshSession(session, { toBlock: 15n });
        const expected = {
            isSynced: false,
            indexedHeight: 16n,
            chainHeight: 16n,
            fullyScannedHeight: 15n,
            unscannedRanges: [{ fromBlock: 16n, toBlock: 16n }],
        };
        expect(await session.getScanStatus()).toMatchObject(expected);
        expect((await h.store.readSnapshot(session.scope)).compactIndexedHead).toEqual({
            number: 16n,
            hash: hex(16n),
        });
        h.head(15n);
        const cache = evict
            ? compactFixture(h.options.protocol, h.reader, h.rpc, [h.receipt], 15n)
            : f;
        const reopened = new WalletSession(
            sessionOptions({
                ...h.options,
                protocolRpc: cache.protocolRpc,
                publicHistory: cache.history,
            })
        );
        expect(await reopened.getScanStatus()).toMatchObject(expected);
        await reopened.scanHistory(testDecryptor);
        expect(await reopened.getScanStatus()).toMatchObject(expected);
        h.head(16n);
        cache.finalize(16n);
        await reopened.scanHistory(testDecryptor);
        expect(await reopened.getScanStatus()).toMatchObject({
            isSynced: true,
            fullyScannedHeight: 16n,
        });
        expect(cache.requests.at(-1)).toEqual({ fromBlock: 16, toBlock: 16, direction: "forward" });
    }
);

it("retains the verified index when only a later spent observation was orphaned", async () => {
    const { h, session } = await compactAccount(15n);
    h.reader.getBlockByTag = async (tag) => (tag === "finalized" ? h.reader.getBlock(14n) : null);
    h.reader.getLatestBlockNumber = async () => 18n;
    await refreshSession(session, { toBlock: 15n });
    h.head(15n);
    h.fork(17n);
    const fresh = compactFixture(h.options.protocol, h.reader, h.rpc, [h.receipt], 15n);
    const reopened = new WalletSession(
        sessionOptions({
            ...h.options,
            protocolRpc: fresh.protocolRpc,
            publicHistory: fresh.history,
        })
    );
    await reopened.scanHistory(testDecryptor);
    expect(await reopened.getScanStatus()).toMatchObject({
        indexedHeight: 16n,
        chainHeight: 18n,
        isSynced: false,
        unscannedRanges: [{ fromBlock: 16n, toBlock: 16n }],
    });
});

it("persists the goal of an empty discovery poll without a spent-state update", async () => {
    const { h, session } = await compactAccount(15n);
    h.head(15n);
    await session.scanHistory(testDecryptor);
    h.head(16n);
    await session.scanHistory(testDecryptor, { refreshState: false });
    const state = await h.store.readSnapshot(session.scope);
    expect(state.compactIndexedHead).toEqual({ number: 16n, hash: hex(16n) });
    expect(state.discoveryThrough?.number).toBe(15n);
    expect(state.observedThrough?.number).toBe(15n);
});

it("allows a lower compact target after confirming that the old target was orphaned", async () => {
    const { h, session } = await compactAccount(15n);
    h.reader.getBlockByTag = async (tag) => (tag === "finalized" ? h.reader.getBlock(14n) : null);
    h.reader.getLatestBlockNumber = async () => 16n;
    await refreshSession(session, { toBlock: 15n });
    h.head(15n);
    h.fork(16n);
    const fresh = compactFixture(h.options.protocol, h.reader, h.rpc, [h.receipt], 15n);
    const reopened = new WalletSession(
        sessionOptions({
            ...h.options,
            protocolRpc: fresh.protocolRpc,
            publicHistory: fresh.history,
        })
    );
    await reopened.scanHistory(testDecryptor);
    expect(await reopened.getScanStatus()).toMatchObject({
        indexedHeight: 15n,
        chainHeight: 16n,
        isSynced: true,
    });
    expect((await h.store.readSnapshot(session.scope)).compactIndexedHead).toEqual({
        number: 15n,
        hash: hex(15n),
    });
});

it("removes orphaned archived notes and preserves stable record history across compact rollback and reset", async () => {
    const h = await sharedHarness();
    const store = new MemoryWalletStore({ recentRecords: 0 });
    const source = compactFixture(h.options.protocol, h.reader, h.rpc, [h.receipt], 16n);
    h.reader.getBlockByTag = async (tag) => (tag === "finalized" ? h.reader.getBlock(14n) : null);
    const open = () =>
        new WalletSession(
            sessionOptions({
                ...h.options,
                store,
                protocolRpc: source.protocolRpc,
                publicHistory: source.history,
            })
        );
    const session = open();
    await session.scanHistory(testDecryptor);
    const retained = hex(102n),
        orphan = hex(103n);
    await store.transaction(session.scope, (draft) => {
        for (const [index, id, number] of [
            [1, retained, 13n],
            [2, orphan, 15n],
        ] as const) {
            draft.notes[id] = {
                ...draft.notes[vectors.note.commitment]!,
                commitment: id,
                leafIndex: index,
                blockNumber: number,
                blockHash: hex(number),
                spent: "spent",
                checkedThrough: { number, hash: hex(number) },
            };
        }
        draft.operations.stable = {
            id: "stable",
            status: "confirmed",
            inputs: [retained],
            confirmedAt: { number: 13n, hash: hex(13n) },
            payload: { externalized: true },
        };
    });
    expect(
        (await store.readRecords(session.scope, { kind: "notes" })).items.filter((r) => r.archived)
    ).toHaveLength(2);
    h.fork(15n);
    await open().scanHistory(testDecryptor, { reset: true });
    const notes = await store.readRecords(session.scope, { kind: "notes" });
    expect(notes.items.some((r) => r.id === orphan)).toBe(false);
    expect(notes.items.find((r) => r.id === retained)).toMatchObject({
        archived: true,
        canonical: "current",
    });
    const operations = await store.readRecords(session.scope, { kind: "operations" });
    expect(operations.items).toMatchObject([
        { id: "stable", archived: true, canonical: "current", value: { status: "confirmed" } },
    ]);
});

it.each([false, true])(
    "replays orphaned coverage after a cache replacement even when the public cache already rewound once (%s)",
    async (secondFork) => {
        const h = await sharedHarness();
        const open = (cache: ReturnType<typeof compactFixture>, store = h.store) =>
            new WalletSession(
                sessionOptions({
                    ...h.options,
                    store,
                    protocolRpc: cache.protocolRpc,
                    publicHistory: cache.history,
                })
            );
        const old = compactFixture(h.options.protocol, h.reader, h.rpc, [], 16n);
        const first = open(old);
        await first.scanHistory(testDecryptor, { inventoryOnly: true });

        h.fork(15n);
        const r = { ...h.receipt, block: await h.reader.getBlock(15n) };
        const fresh = compactFixture(h.options.protocol, h.reader, h.rpc, [r], 16n);
        await fresh.history.synchronize();
        // Second fork at height 16 only, leaving replacement's 15 intact.
        if (secondFork) {
            const prior = h.reader.getBlock.bind(h.reader);
            const canonical = await prior(16n);
            const next = { ...canonical, hash: hex(2016n) };
            h.reader.getBlock = async (n) => (n === 16n ? next : prior(n));
            fresh.protocolRpc.getStatus = async () => ({ indexedHead: next });
            await fresh.history.synchronize();
        }
        const reopened = open(fresh);
        await reopened.scanHistory(testDecryptor, { inventoryOnly: true });

        const control = open(fresh, new MemoryWalletStore());
        await control.scanHistory(testDecryptor, { inventoryOnly: true });

        const status = await reopened.getScanStatus();
        const freshAmount = (await control.balance(token)).availableKnown;
        const previousAmount = (await reopened.balance(token)).availableKnown;
        expect(status).toMatchObject({
            isSynced: true,
            unscannedRanges: [],
            fullyScannedHeight: 16n,
        });
        expect(freshAmount).toBe(70n);
        expect(previousAmount).toEqual(freshAmount);
        const restored = await h.store.readSnapshot(reopened.scope);
        expect(restored.notes[vectors.note.commitment]).toMatchObject({
            blockNumber: 15n,
            blockHash: hex(1015n),
        });
        expect(Object.keys(restored.notes)).toHaveLength(1);
    }
);

it("keeps the old branch fenced after an offline attempt to append an adjacent conflicting page", async () => {
    const { h, session } = await compactAccount(13n);
    h.head(13n);
    await session.scanHistory(testDecryptor, { inventoryOnly: true });
    expect((await session.balance(token)).availableKnown).toBe(70n);
    h.fork(13n);
    h.head(16n);
    const fresh = compactFixture(h.options.protocol, h.reader, h.rpc, [], 16n);
    await fresh.history.synchronize({ fromBlock: 14n, toBlock: 16n });
    const open = () =>
        new WalletSession(
            sessionOptions({
                ...h.options,
                protocolRpc: fresh.protocolRpc,
                publicHistory: fresh.history,
            })
        );
    const offline = open();
    await expect(
        offline.scanHistory(testDecryptor, { offline: true, fromBlock: 14n })
    ).rejects.toThrow(/unavailable|resync/);
    expect((await offline.getScanStatus()).isSynced).toBe(false);
    expect((await offline.balance(token)).availableKnown).toBeNull();
    const online = open();
    await online.scanHistory(testDecryptor, { inventoryOnly: true });
    expect((await online.getScanStatus()).isSynced).toBe(true);
    expect((await online.balance(token)).availableKnown).toBe(0n);
});

it.each(["scanHistory", "refresh"] as const)(
    "keeps the verified target from %s when the requested start is above the index",
    async (mode) => {
        const { h, session } = await compactAccount(14n);
        h.head(14n);
        await session.scanHistory(testDecryptor);
        h.head(16n);
        const future = { fromBlock: 17n };
        await expect(
            mode === "refresh"
                ? session.refresh(future)
                : session.scanHistory(testDecryptor, future)
        ).rejects.toThrow(/pending indexing/);
        const replacement = compactFixture(h.options.protocol, h.reader, h.rpc, [], 14n);
        h.head(14n);
        const reopened = new WalletSession(
            sessionOptions({
                ...h.options,
                protocolRpc: replacement.protocolRpc,
                publicHistory: replacement.history,
            })
        );
        await reopened.scanHistory(testDecryptor);
        expect(await reopened.getScanStatus()).toMatchObject({
            indexedHeight: 16n,
            fullyScannedHeight: 14n,
            unscannedRanges: [{ fromBlock: 15n, toBlock: 16n }],
            isSynced: false,
        });
    }
);

it.each(["scanHistory", "refresh"] as const)(
    "preserves the first compact target after receipt coverage and an empty %s poll",
    async (mode) => {
        const { h, session } = await compactAccount(14n);
        h.head(14n);
        await refreshSession(h.a, {});
        h.head(16n);
        await expect(
            mode === "refresh" ? session.refresh() : session.scanHistory(testDecryptor)
        ).rejects.toThrow(/pending indexing/);
        const pending = await h.store.readSnapshot(session.scope);
        expect(pending.compactHistory).toBeUndefined();
        expect(pending.compactIndexedHead).toEqual({ number: 16n, hash: hex(16n) });
        expect(pending.discoveryThrough?.number).toBe(14n);
        expect(await h.a.getScanStatus()).toMatchObject({
            indexedHeight: 16n,
            isSynced: false,
            unscannedRanges: [{ fromBlock: 15n, toBlock: 16n }],
        });
        h.head(15n);
        let available = 15n;
        const live = h.reader.getBlock.bind(h.reader);
        h.reader.getLatestBlockNumber = async () => available;
        h.reader.getBlock = async (n) => {
            if (n > available) throw Error("short replica");
            return live(n);
        };
        const replacement = compactFixture(h.options.protocol, h.reader, h.rpc, [], 15n);
        const reopened = new WalletSession(
            sessionOptions({
                ...h.options,
                protocolRpc: replacement.protocolRpc,
                publicHistory: replacement.history,
            })
        );
        await reopened.scanHistory(testDecryptor);
        expect(await reopened.getScanStatus()).toMatchObject({
            indexedHeight: 16n,
            fullyScannedHeight: 15n,
            unscannedRanges: [{ fromBlock: 16n, toBlock: 16n }],
            isSynced: false,
        });
        h.head(16n);
        available = 16n;
        replacement.finalize(16n);
        await reopened.scanHistory(testDecryptor);
        expect((await reopened.getScanStatus()).isSynced).toBe(true);
    }
);

it("rejects a receipt rebuild that conflicts with the prior compact finalized checkpoint", async () => {
    const { h, session } = await compactAccount();
    h.reader.getBlockByTag = async () => h.reader.getBlock(14n);
    await session.scanHistory(testDecryptor);
    const before = await h.store.readSnapshot(session.scope);
    expect(before.compactFinalized?.number).toBe(14n);
    h.fork(14n);
    await expect(
        h.a.scanHistory(testDecryptor, { reset: true, inventoryOnly: true })
    ).rejects.toThrow(/finalized checkpoint conflict/);
    expect(await h.store.readSnapshot(session.scope)).toEqual(before);
});

it("refuses to advance finality across a stale adjacent native header", async () => {
    const { h, f, session } = await compactAccount();
    h.head(14n);
    await session.synchronizeHistory();
    const before = await f.history.snapshot();
    h.head(16n);
    h.fork(14n);
    const live = h.reader.getBlock.bind(h.reader);
    h.reader.getBlock = async (n) => (n === 14n ? block(n) : live(n));
    h.reader.getBlockByTag = async () => live(15n);
    await expect(session.synchronizeHistory()).rejects.toThrow(/checkpoint changed/);
    expect(await f.history.snapshot()).toEqual(before);
    h.reader.getBlock = live;
    await session.synchronizeHistory();
    expect((await f.history.snapshot()).verifiedFinalized?.hash).toBe(hex(1015n));
});

it.each([false, true])(
    "only joins an offline compact suffix with a proven boundary (adjacent %s)",
    async (adjacent) => {
        const { h, session } = await compactAccount(13n);
        h.head(13n);
        await session.scanHistory(testDecryptor, { inventoryOnly: true });
        h.head(16n);
        const cache = compactFixture(h.options.protocol, h.reader, h.rpc, [], 16n);
        const fromBlock = adjacent ? 14n : 15n;
        await cache.history.synchronize({ fromBlock, toBlock: 16n });
        const open = () =>
            new WalletSession(
                sessionOptions({
                    ...h.options,
                    protocolRpc: cache.protocolRpc,
                    publicHistory: cache.history,
                })
            );
        const offline = open();
        const reads = vi.mocked(h.reader.getBlock).mock.calls.length;
        const task = offline.scanHistory(testDecryptor, { fromBlock, offline: true });
        if (adjacent) {
            await task;
            expect((await offline.getScanStatus()).isSynced).toBe(true);
        } else {
            await expect(task).rejects.toThrow(/continuity/);
            expect((await offline.balance(token)).availableKnown).toBeNull();
            const previous = await h.store.readSnapshot(session.scope);
            expect(previous.compactRebuildCheckpoint).toEqual({ number: 13n, hash: hex(13n) });
            expect(previous.discoveryThrough).toEqual(previous.compactRebuildCheckpoint);
        }
        expect(vi.mocked(h.reader.getBlock).mock.calls).toHaveLength(reads);
        const resumed = open();
        await resumed.scanHistory(testDecryptor, { inventoryOnly: true });
        expect((await resumed.getScanStatus()).isSynced).toBe(true);
        expect((await resumed.balance(token)).availableKnown).toBe(70n);
    }
);

it("extends contiguous empty compact pages without rereading all notes, but audits pending submissions", async () => {
    const { h, f, session } = await compactAccount(16n);
    const scan = () => session.scanHistory(testDecryptor, { inventoryOnly: true });
    await scan();
    const read = vi.mocked(h.reader.isSpent);
    expect(read).toHaveBeenCalled();
    read.mockClear();
    h.head(17n);
    f.finalize(17n);
    await scan();
    expect(read).not.toHaveBeenCalled();
    const state = await h.store.readSnapshot(session.scope);
    expect(state.notes[vectors.note.commitment]?.checkedThrough?.number).toBe(17n);
    await h.store.transaction(session.scope, (d) => {
        d.operations.pending = {
            id: "pending",
            status: "uncertain",
            inputs: [vectors.note.commitment],
            payload: { externalized: true },
        };
        d.reservations[vectors.note.commitment] = "pending";
    });
    h.head(18n);
    f.finalize(18n);
    await scan();
    expect(read).toHaveBeenCalled();
    expect((await h.store.readSnapshot(session.scope)).reservations[vectors.note.commitment]).toBe(
        "pending"
    );
});

it("keeps compact inventory on the indexed tip and audits it again after five minutes or an explicit payment read", async () => {
    const { h, f, session } = await compactAccount(16n);
    let latest = 17n;
    h.reader.getLatestBlockNumber = async () => latest;
    const scan = () => session.scanHistory(testDecryptor, { inventoryOnly: true });
    await scan();
    const read = vi.mocked(h.reader.isSpent);
    read.mockClear();
    await scan();
    h.head(17n);
    f.finalize(17n);
    latest = 18n;
    await scan();
    expect(read).not.toHaveBeenCalled();
    expect((await h.store.readSnapshot(session.scope)).observedThrough?.number).toBe(17n);
    h.spent();
    h.head(317n);
    f.finalize(317n);
    latest = 318n;
    await scan();
    expect(read).toHaveBeenCalled();
    expect((await h.store.readSnapshot(session.scope)).notes[vectors.note.commitment]?.spent).toBe(
        "spent"
    );
    read.mockClear();
    await session.scanHistory(testDecryptor, {
        fromBlock: 319n,
        toBlock: 318n,
        inventoryOnly: true,
    });
    expect(read).toHaveBeenCalled();
});
