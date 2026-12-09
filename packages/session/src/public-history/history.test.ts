import { MerkleFixture } from "../../../../test-support/merkle-fixture";
import { encodeNoteLogs, noteLogs } from "../../../../test-support/note-event-fixtures";
import { expect, it, vi } from "vitest";
import type { ChainReader, ProtocolDataProvider } from "@invisi-labs/protocol";
import type { Protocol } from "@invisi-labs/rpc";
import { MemoryAtomicRecords } from "../storage/store";
import { PublicHistoryStore } from "./store";
import { PublicHistory } from "./history";

const hex = (n: bigint) => `0x${n.toString(16).padStart(64, "0")}` as const;
const block = (number: bigint) => ({
    number,
    hash: hex(number),
    parentHash: hex(number - 1n),
    timestamp: number,
});

function fixture(broken?: bigint) {
    let active = 0;
    let peak = 0;
    const reader = {
        getChainId: async () => 97n,
        getBlock: vi.fn(async (number: bigint) => {
            peak = Math.max(peak, ++active);
            try {
                await Promise.resolve();
                return {
                    ...block(number),
                    ...(number === broken ? { parentHash: hex(999n) } : {}),
                };
            } finally {
                active--;
            }
        }),
    } as unknown as ChainReader;
    const protocol = {
        context: { chainId: 97n, protocolAddress: `0x${"11".repeat(20)}` },
        deployment: { protocol: { fromBlock: 100n, runtimeCodeHash: hex(1n) } },
        validateDeployment: async () => {},
    } as unknown as Protocol;
    const protocolRpc = {
        getStatus: async () => ({ indexedHead: block(115n) }),
        getNoteUpdates: async () => ({ block: block(115n), notes: [] }),
        getCreditTransitions: async () => ({ block: block(115n), transitions: [] }),
    } as unknown as ProtocolDataProvider;
    const history = new PublicHistory({
        reader,
        protocol,
        protocolRpc,
        store: new PublicHistoryStore(new MemoryAtomicRecords(), { persistent: false }),
    });
    return { history, peak: () => peak };
}

it("reads page headers concurrently with a bounded request count and preserves their order", async () => {
    const { history, peak } = fixture();
    await history.synchronize({ fromBlock: 100n, toBlock: 115n });
    expect(peak()).toBeGreaterThan(1);
    expect(peak()).toBeLessThanOrEqual(8);
    const page = await history.options.store.pageAt(history.scope, 100n);
    expect(page?.headers.map((value) => value.number)).toEqual(
        Array.from({ length: 16 }, (_, index) => 100n + BigInt(index))
    );
});

it("rejects a broken parent link across concurrent batches without committing coverage", async () => {
    const { history } = fixture(108n);
    await expect(history.synchronize({ fromBlock: 100n, toBlock: 115n })).rejects.toThrow(
        "noncanonical public history headers"
    );
    expect((await history.snapshot()).coverage).toEqual([]);
    expect((await history.snapshot()).pages).toEqual([]);
});

it("pins one validated indexed status per synchronization while keeping fresh canonical fences", async () => {
    const { history } = fixture();
    const rpc = history.options.protocolRpc;
    const getStatus = vi.spyOn(rpc, "getStatus");
    rpc.getNoteUpdates = async (_context, range) => ({ block: block(range.toBlock), notes: [] });
    rpc.getCreditTransitions = async (_context, range) => ({
        block: block(range.toBlock),
        transitions: [],
    });
    await history.synchronize({ pageSize: 1 });
    expect(getStatus).toHaveBeenCalledTimes(1);
    expect((await history.snapshot()).coverage?.[0]?.block.number).toBe(115n);
    await history.synchronize({ pageSize: 1 });
    expect(getStatus).toHaveBeenCalledTimes(2);
});
it("uses optional batch headers and rejects partial or out-of-order results before committing", async () => {
    const { history } = fixture();
    const getBlocks = vi.fn(async (numbers: readonly bigint[]) => numbers.map(block));
    history.options.reader.getBlocks = getBlocks;
    await history.synchronize({ fromBlock: 100n, toBlock: 115n });
    expect(getBlocks).toHaveBeenCalledTimes(1);
    expect(getBlocks.mock.calls[0]![0]).toHaveLength(16);
    for (const bad of ["partial", "reordered", "broken-parent"] as const) {
        const f = fixture();
        f.history.options.reader.getBlocks = async (numbers) => {
            const blocks = numbers.map(block);
            if (bad === "partial") return blocks.slice(1);
            if (bad === "reordered") return blocks.reverse();
            blocks[8] = { ...blocks[8]!, parentHash: hex(999n) };
            return blocks;
        };
        await expect(f.history.synchronize({ fromBlock: 100n, toBlock: 115n })).rejects.toThrow(
            /public history headers/
        );
        expect((await f.history.snapshot()).coverage).toEqual([]);
    }
});

it("hands a full 256-block public page to the bulk reader in one call", async () => {
    const { history } = fixture();
    const end = 355n;
    const rpc = history.options.protocolRpc;
    rpc.getStatus = async () => ({ indexedHead: block(end) });
    rpc.getNoteUpdates = async () => ({ block: block(end), notes: [] });
    rpc.getCreditTransitions = async () => ({ block: block(end), transitions: [] });
    const getBlocks = vi.fn(async (numbers: readonly bigint[]) => numbers.map(block));
    history.options.reader.getBlocks = getBlocks;

    const { page } = await history.acquirePage(100n, end, { pageSize: 256 });

    expect(getBlocks.mock.calls).toEqual([
        [Array.from({ length: 256 }, (_, index) => 100n + BigInt(index))],
    ]);
    expect(page.headers).toEqual(
        Array.from({ length: 256 }, (_, index) => block(100n + BigInt(index)))
    );
});

it.runIf(!!process.env.WALLET_PERF)(
    "benchmarks cold and warm full-header history acquisition",
    async () => {
        for (const batched of [false, true]) {
            let headerRequests = 0;
            const pause = () => new Promise((resolve) => setTimeout(resolve, 10));
            const { history } = fixture();
            const reader = history.options.reader;
            reader.getBlock = async (n) => {
                headerRequests++;
                await pause();
                return block(n);
            };
            if (batched)
                reader.getBlocks = async (numbers) => {
                    headerRequests++;
                    await pause();
                    return numbers.map(block);
                };
            const rpc = history.options.protocolRpc;
            rpc.getStatus = async () => ({ indexedHead: block(355n) });
            rpc.getNoteUpdates = async (_context, range) => ({
                block: block(range.toBlock),
                notes: [],
            });
            rpc.getCreditTransitions = async (_context, range) => ({
                block: block(range.toBlock),
                transitions: [],
            });
            let started = performance.now();
            await history.synchronize({ fromBlock: 100n, toBlock: 355n, pageSize: 256 });
            console.log(
                JSON.stringify({
                    scenario: "cold-public-256",
                    batched,
                    elapsedMs: performance.now() - started,
                    headerRequests,
                    latencyMs: 10,
                })
            );
            headerRequests = 0;
            started = performance.now();
            await history.synchronize({ fromBlock: 100n, toBlock: 355n, pageSize: 256 });
            console.log(
                JSON.stringify({
                    scenario: "warm-public-256",
                    batched,
                    elapsedMs: performance.now() - started,
                    headerRequests,
                    latencyMs: 10,
                })
            );
            expect((await history.snapshot()).coverage?.[0]?.block.number).toBe(355n);
        }
    }
);

async function cachedHistory() {
    const { history } = fixture();
    const { generation } = await history.snapshot();
    for (let i = 0n; i < 40n; i++) {
        const anchor = block(100n + 2n * i);
        await history.options.store.append(
            history.scope,
            {
                fromBlock: anchor.number,
                block: anchor,
                headers: [anchor],
                receipts: [],
                logs: [],
                verifiedPositions: [],
            },
            generation
        );
    }
    return { history, generation };
}

it("profiles cached canonical history with 40 disjoint anchors", async () => {
    const { history, generation } = await cachedHistory();
    const reader = history.options.reader;
    const delay = () => new Promise<void>((resolve) => setTimeout(resolve, 2));
    const single = vi.fn(async (number: bigint) => {
        await delay();
        return block(number);
    });
    const batch = vi.fn(async (numbers: readonly bigint[]) => {
        await delay();
        return numbers.map(block);
    });
    reader.getBlock = single;
    Reflect.set(reader, "getCanonicalBlocks", batch);
    const runs: number[] = [];
    for (let i = 0; i < 7; i++) {
        const start = performance.now();
        expect((await history.validateCanonical()).generation).toBe(generation);
        runs.push(performance.now() - start);
    }
    console.info("history-anchor profile", {
        requests: (single.mock.calls.length + batch.mock.calls.length) / runs.length,
        medianMs: runs.sort((a, b) => a - b)[3]!.toFixed(2),
    });
});

it("refuses malformed canonical batches and rewinds after a cached anchor changes", async () => {
    const { history, generation } = await cachedHistory();
    const reader = history.options.reader;
    reader.getCanonicalBlocks = async (numbers) => numbers.slice(1).map(block);
    await expect(history.validateCanonical()).rejects.toThrow("invalid canonical history headers");
    expect((await history.snapshot()).generation).toBe(generation);

    const last = 178n;
    const previous = reader.getBlock.bind(reader);
    reader.getBlock = async (number) =>
        number === last ? { ...block(last), hash: hex(999n) } : previous(number);
    const batch = vi.fn((numbers: readonly bigint[]) =>
        Promise.all(numbers.map((number) => reader.getBlock(number)))
    );
    reader.getCanonicalBlocks = batch;
    const state = await history.validateCanonical();
    expect(state.generation).toBe(generation + 1);
    expect(state.pages.some((page) => page.block.number === last)).toBe(false);
    expect(batch.mock.calls.every(([numbers]) => numbers.length <= 20)).toBe(true);
});

it.each(["valid", "short", "reordered", "tampered", "reorg", "chain changed"] as const)(
    "checks every proof before committing public coverage with a %s batch",
    async (response) => {
        const { history } = fixture();
        const { reader, protocolRpc, protocol } = history.options;
        const anchor = block(115n);
        const hash = hex(999n);
        const commitments = [hex(1n), hex(2n)];
        const tokenAddress = `0x${"22".repeat(20)}` as const;
        const tree = await MerkleFixture.create();
        for (const commitment of commitments) await tree.insert(BigInt(commitment));
        const root = hex(tree.getRoot());
        const proofs = commitments.map((leaf, leafIndex) => ({
            treeId: 1n,
            leafIndex,
            leaf,
            root,
            path: tree.getProof(leafIndex).merklePath,
            block: anchor,
        }));
        protocolRpc.getNoteUpdates = async () => ({
            block: anchor,
            notes: commitments.map((commitment, leafIndex) => ({
                block: anchor,
                transactionHash: hash,
                tokenAddress,
                treeId: 1n,
                leafIndex,
                commitment,
                ciphertext: "0x",
                clue: "0x",
                logIndex: 3,
                kind: "note",
            })),
        });
        reader.getReceipt = async () => ({
            block: anchor,
            transactionHash: hash,
            status: "success",
            logs: encodeNoteLogs(
                noteLogs(
                    protocol.context,
                    {
                        token: tokenAddress,
                        commitments,
                        deliveries: commitments.map(() => ({ ciphertext: "0x", clue: "0x" })),
                    },
                    { transactionHash: hash }
                )
            ),
        });
        const knownRoot = vi.fn(
            async (...[, , candidate]: Parameters<ChainReader["isKnownRoot"]>) => candidate === root
        );
        reader.isKnownRoot = knownRoot;
        const batch = vi.fn(async () => {
            if (response === "short") return proofs.slice(0, 1);
            if (response === "reordered") return [...proofs].reverse();
            if (response === "tampered") {
                const second = proofs[1]!;
                return [proofs[0]!, { ...second, path: [7n, ...second.path.slice(1)] }];
            }
            if (response === "reorg")
                reader.getBlock = async (number) => ({ ...block(number), hash: hex(1000n) });
            if (response === "chain changed")
                reader.getChainId = async () => protocol.context.chainId + 1n;
            return proofs;
        });
        protocolRpc.getMemberships = batch;
        protocolRpc.getMembership = vi.fn(async () => {
            throw Error("unexpected unbatched membership request");
        });
        const scan = history.acquirePage(115n, 115n);
        if (response === "valid") {
            expect((await scan).page.verifiedPositions).toHaveLength(2);
        } else {
            const errors = {
                short: "incomplete public membership batch",
                reordered: "membership context/root mismatch",
                tampered: "membership path does not produce canonical root",
                reorg: "canonical history changed during synchronization",
                "chain changed": "history chain changed during synchronization",
            };
            await expect(scan).rejects.toThrow(errors[response]);
            expect((await history.snapshot()).coverage).toEqual([]);
        }
        expect(knownRoot).toHaveBeenCalledTimes(
            response === "short" || response === "reordered" ? 0 : 1
        );
        expect(batch).toHaveBeenCalledOnce();
        expect(batch).toHaveBeenCalledWith(
            protocol.context,
            commitments.map((commitment, leafIndex) =>
                expect.objectContaining({ treeId: 1n, leafIndex, commitment })
            ),
            anchor
        );
        expect(protocolRpc.getMembership).not.toHaveBeenCalled();
    }
);
