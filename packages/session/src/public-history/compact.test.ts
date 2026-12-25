import type { ChainReader } from "@invisi-labs/protocol";
import { Protocol, ProtocolRpcClient } from "@invisi-labs/rpc";
import { TrustedProvider } from "@invisi-labs/rpc/trusted-provider";
import { keccak256 } from "ethers";
import { expect, it, vi } from "vitest";
import { MemoryAtomicRecords } from "../storage/store";
import { PublicHistoryStore } from "./store";
import { PublicHistory } from "./history";
import { priorityPages } from "./scan-order";
import type { WalletScope, WalletStore } from "../storage/state";

const hash = (n: number | bigint) => `0x${n.toString(16).padStart(64, "0")}` as const;
const block = (number: bigint) => ({
    number,
    timestamp: number,
    hash: hash(number),
    parentHash: hash(number - 1n),
});
const address = `0x${"11".repeat(20)}` as const;
const protocol = new Protocol({
    deployment: {
        chainId: 97n,
        protocol: { fromBlock: 1n, address, runtimeCodeHash: keccak256("0x01") as `0x${string}` },
    },
});

function fragment(height: number, part = 0, parts = 1) {
    return {
        height,
        hash: hash(height),
        parentHash: hash(height - 1),
        timestamp: height,
        part,
        parts,
        transactions: [
            {
                txIndex: part,
                txHash: hash(height * 100 + part),
                changes: [
                    {
                        logIndex: part,
                        emitter: address,
                        name: "CreditRevoked",
                        args: {
                            token: "0x" + "00".repeat(20),
                            owner: address,
                            grantId: String(part + 1),
                            feeAmount: "0",
                            feeRecipient: "0x" + "00".repeat(20),
                        },
                    },
                ],
            },
        ],
    };
}
function interval(
    from: number,
    through: number,
    blocks: ReturnType<typeof fragment>[] = [],
    nextCursor: string | null = null
) {
    return { covered: { from, through, endHash: hash(through) }, blocks, nextCursor };
}

function fixture(pages: unknown[], head = 1_000_000, finalized?: bigint) {
    let statusReads = 0;
    const requests: Record<string, unknown>[] = [];
    const reader = {
        getChainId: async () => 97n,
        getCode: async () => "0x01",
        getBlock: vi.fn(async (n: bigint) => block(n)),
        getLatestBlockNumber: async () => BigInt(head),
        getReceipt: vi.fn(),
    } as unknown as ChainReader;
    const client = new ProtocolRpcClient({
        url: "https://rpc.example/v1",
        reader,
        deployment: protocol.deployment,
        fetch: async (_, init) => {
            const { method, params, id } = JSON.parse(init!.body as string);
            let result;
            if (method === "invisi_getStatus") {
                statusReads++;
                const available = (height: bigint) => ({
                    status: "available",
                    block: block(height),
                });
                result = {
                    apiVersion: "v1",
                    protocolVersion: "1",
                    deployment: protocol.deployment,
                    indexedHead: block(BigInt(head)),
                    ...(finalized !== undefined
                        ? {
                              finality: {
                                  latest: available(BigInt(head) + 3n),
                                  safe: available(BigInt(head) + 2n),
                                  finalized: available(finalized),
                              },
                          }
                        : {}),
                };
            } else {
                if (method !== "invisi_getEvents") throw Error("Unexpected request");
                requests.push(params[0]);
                const page = pages.shift();
                if (typeof page === "number")
                    return new Response(
                        JSON.stringify({
                            jsonrpc: "2.0",
                            id,
                            error: { code: page, message: "rpc" },
                        })
                    );
                result = {
                    compactVersion: 1,
                    chainId: "97",
                    protocolAddress: address,
                    direction: params[0].direction,
                    ...(page as object),
                };
            }
            return new Response(
                JSON.stringify({ jsonrpc: "2.0", id, result }, (_, v) =>
                    typeof v === "bigint" ? String(v) : v
                )
            );
        },
    });
    const store = new PublicHistoryStore(new MemoryAtomicRecords(), { persistent: false });
    const options = { store, reader, protocol, protocolRpc: client };
    return {
        options,
        statusReads: () => statusReads,
        requests,
        client,
        reader,
        store,
        history: new PublicHistory({ ...options, source: "compact" }),
    };
}

it("rechecks one saved floor and the reversible tail without filling 150 old gaps", async () => {
    const f = fixture([], 400, 300n);
    const { serializeRecord } = await import("../storage/codec");
    const before = await f.history.snapshot();
    const coverage = Array.from({ length: 150 }, (_, i) => {
        const height = BigInt(2 * i + 1);
        return { fromBlock: height, block: block(height) };
    });
    coverage.push({ fromBlock: 310n, block: block(320n) });
    await f.store.records.compareAndSwap(before.scopeKey, 0, {
        revision: 1,
        data: serializeRecord({ ...before, revision: 1, coverage, verifiedFinalized: block(300n) }),
    });
    const reopened = new PublicHistory({ ...f.options, source: "compact" });
    expect((await reopened.validateCanonical()).coverage).toEqual(coverage);
    expect(vi.mocked(f.reader.getBlock).mock.calls.map(([n]) => n)).toEqual([300n, 320n]);
    vi.mocked(f.reader.getBlock).mockImplementation(async (n) =>
        n === 320n ? { ...block(n), hash: hash(4000) } : block(n)
    );
    const rewound = await reopened.validateCanonical();
    expect(rewound.coverage).toEqual(coverage.slice(0, -1));
    expect(rewound.generation).toBe(2);
    vi.mocked(f.reader.getBlock).mockResolvedValueOnce({ ...block(300n), hash: hash(999) });
    await expect(reopened.validateCanonical()).rejects.toThrow(/finalized checkpoint conflict/);
    expect(await reopened.snapshot()).toEqual(rewound);
});

it("uses compact history automatically only for the selected trusted publisher", async () => {
    const { client, options, history } = fixture([]);
    const reader = new TrustedProvider(client, protocol.context);
    const trusted = { ...options, reader, protocolRpc: client.withReader(reader) };
    expect(new PublicHistory(trusted).source).toBe("compact");
    expect(new PublicHistory({ ...trusted, source: "receipts" }).source).toBe("receipts");
    const audit = new PublicHistory(options);
    expect(audit.source).toBe("receipts");
    expect(audit.key).not.toEqual(history.key);
});

it("stores sparse clipped coverage, skips empty heights and rechecks only missing gaps", async () => {
    const f = fixture([
        interval(1, 999_999, [fragment(20), fragment(10)]),
        interval(1_000_000, 1_000_000),
    ]);
    const end = await f.history.synchronize({ pageSize: 1 });
    expect(end.number).toBe(999_999n);
    const state = await f.history.snapshot();
    expect(state.compactTip).toEqual(block(999_999n));
    expect(state.pages).toHaveLength(2);
    expect(state.through?.number).toBe(999_999n);
    expect((await f.store.pageAt(f.history.scope, 900_000n))?.headers).toHaveLength(2);
    await f.history.synchronize();
    expect(f.requests).toEqual([
        { fromBlock: 1, toBlock: 1_000_000, direction: "backward" },
        { fromBlock: 1_000_000, toBlock: 1_000_000, direction: "backward" },
    ]);
    expect(vi.mocked(f.reader.getBlock).mock.calls.length).toBeLessThan(32);
    expect(f.reader.getReceipt).not.toHaveBeenCalled();
    await f.history.pruneBefore(1_000_001n);
    expect((await f.history.snapshot()).compactTip).toEqual(block(1_000_000n));
    expect((await f.history.synchronize()).number).toBe(1_000_000n);
    expect(f.requests).toHaveLength(2);
});

it("automatically restarts an interrupted fragmented height after rechecking its last completed anchor", async () => {
    const f = fixture(
        [
            interval(1, 7, [fragment(8, 0, 2)], "resume"),
            -32102,
            interval(7, 7),
            interval(8, 10, [fragment(8, 0, 2), fragment(8, 1, 2)]),
        ],
        10
    );
    await f.history.synchronize({ fromBlock: 1n, toBlock: 10n, blockHash: hash(10) });
    expect(f.requests).toEqual([
        { fromBlock: 1, toBlock: 10, direction: "forward", blockHash: hash(10) },
        { fromBlock: 1, toBlock: 10, direction: "forward", blockHash: hash(10), cursor: "resume" },
        { fromBlock: 7, toBlock: 7, direction: "forward", blockHash: hash(7) },
        { fromBlock: 8, toBlock: 10, direction: "forward", blockHash: hash(10) },
    ]);
    expect((await f.store.pageAt(f.history.scope, 8n))?.logs).toHaveLength(2);
    expect((await f.history.snapshot()).through?.number).toBe(10n);
});

it("does not issue coverage for lag, incorrect event headers, incorrect anchors or malformed continuations", async () => {
    for (const pages of [
        [{ covered: null, blocks: [], nextCursor: null }],
        [interval(1, 10, [{ ...fragment(5), timestamp: 6 }])],
        [{ ...interval(1, 10), covered: { from: 1, through: 10, endHash: hash(11) } }],
        [{ covered: null, blocks: [fragment(1, 0, 2)], nextCursor: "next" }, interval(1, 10, [])],
        [-32103],
        [-32104],
    ]) {
        const f = fixture(pages, 10);
        await expect(f.history.synchronize({ fromBlock: 1n, toBlock: 10n })).rejects.toThrow();
        expect((await f.history.snapshot()).coverage).toEqual([]);
        expect(f.requests.length).toBeLessThanOrEqual(2);
    }
});

it("permits 256 changed heights in one compact batch plus both empty boundary headers", async () => {
    const changes = Array.from({ length: 256 }, (_, index) => fragment(2 + index));
    const f = fixture([interval(1, 258, changes)], 258);
    await f.history.synchronize({ fromBlock: 1n, toBlock: 258n, pageSize: 256 });
    expect((await f.history.snapshot()).pages).toHaveLength(1);
    const page = (await f.store.pageAt(f.history.scope, 1n))!;
    expect(page.headers).toHaveLength(258);
    expect(page.logs).toHaveLength(256);
    expect(f.requests).toHaveLength(1);
    const oneTooMany = { ...page, logs: [...page.logs, { ...page.logs[0]!, blockNumber: 1n }] };
    await expect(f.store.append(f.history.scope, oneTooMany, 1)).rejects.toThrow(/page range/);
    await expect(f.store.append(new PublicHistory(f.options).scope, page, 1)).rejects.toThrow(
        /page range/
    );
});

it("walks past an clipped suffix and cached middle interval to recover older public gaps", async () => {
    const f = fixture(
        [interval(5, 8), { covered: null, blocks: [], nextCursor: null }, interval(1, 4)],
        10
    );
    await f.history.synchronize({ fromBlock: 5n, toBlock: 8n });
    const block = await f.history.synchronize();
    expect(block.number).toBe(8n);
    expect((await f.history.snapshot()).through?.number).toBe(8n);
    expect(f.requests).toEqual([
        { fromBlock: 5, toBlock: 8, direction: "forward" },
        { fromBlock: 9, toBlock: 10, direction: "backward" },
        { fromBlock: 1, toBlock: 4, direction: "backward" },
    ]);
});

it("aborts between cursor pages without publishing another interval or blocking later scans", async () => {
    const f = fixture([interval(1, 4, [], "continue"), interval(5, 10)], 10);
    const controller = new AbortController();
    await expect(
        f.history.synchronize({
            fromBlock: 1n,
            toBlock: 10n,
            signal: controller.signal,
            onProgress(progress) {
                if (progress.state === "committed") controller.abort(Error("pause compact scan"));
            },
        })
    ).rejects.toThrow("pause compact scan");
    expect((await f.history.snapshot()).compactTip).toBeUndefined();
    await f.history.synchronize({ fromBlock: 1n, toBlock: 10n });
    expect(f.requests).toEqual([
        { fromBlock: 1, toBlock: 10, direction: "forward" },
        { fromBlock: 5, toBlock: 10, direction: "forward" },
    ]);
    expect((await f.history.snapshot()).through?.number).toBe(10n);
    expect((await f.history.snapshot()).compactTip).toEqual(block(10n));
});

it("only promotes a forward tip after the cursor ends and forgets it on rewind", async () => {
    const f = fixture([interval(1, 5), interval(6, 7, [], "next"), -32104, interval(8, 9)], 10);
    await f.history.synchronize({ fromBlock: 1n, toBlock: 10n });
    expect((await f.history.snapshot()).compactTip).toEqual(block(5n));
    await expect(f.history.synchronize({ direction: "forward" })).rejects.toThrow();
    const partial = await f.history.snapshot();
    expect(partial.through).toEqual(block(7n));
    expect(partial.compactTip).toBeUndefined();
    const reopened = new PublicHistory({ ...f.options, source: "compact" });
    await reopened.synchronize({ direction: "forward" });
    expect((await reopened.snapshot()).compactTip).toEqual(block(9n));
    expect(f.requests.at(-1)).toEqual({ fromBlock: 8, toBlock: 10, direction: "forward" });
    await f.store.rewind(reopened.scope, 7n, block(7n));
    expect((await reopened.snapshot()).compactTip).toBeUndefined();
});

it("keeps an automatic clipped tip through empty polls and unrelated manual reads", async () => {
    const f = fixture(
        [
            interval(1, 5),
            { covered: null, blocks: [], nextCursor: null },
            { covered: null, blocks: [], nextCursor: null },
            { covered: null, blocks: [], nextCursor: null },
        ],
        10
    );
    await f.history.synchronize({ fromBlock: 1n, toBlock: 5n });
    expect((await f.history.snapshot()).compactTip).toBeUndefined();
    await expect(f.history.synchronize({ fromBlock: 8n, toBlock: 10n })).rejects.toThrow(/pending/);
    expect((await f.history.snapshot()).compactTip).toBeUndefined();
    expect((await f.history.synchronize()).number).toBe(5n);
    expect((await f.history.synchronize()).number).toBe(5n);
    expect((await f.history.snapshot()).compactTip).toEqual(block(5n));
    expect(f.requests).toHaveLength(4);
});

it("caps automatic public synchronization before a future chain read and keeps pinned endpoints exact", async () => {
    const f = fixture([interval(1, 8)], 10);
    f.reader.getLatestBlockNumber = async () => 8n;
    vi.mocked(f.reader.getBlock).mockImplementation(async (n) => {
        if (n > 8n) throw Error("future header read");
        return block(n);
    });
    expect((await f.history.synchronize({ toBlock: 5_000_000n })).number).toBe(8n);
    await expect(f.history.synchronize({ fromBlock: 9n, toBlock: 10n })).rejects.toThrow(
        /pending indexing/
    );
    expect(f.requests).toEqual([{ fromBlock: 1, toBlock: 8, direction: "backward" }]);
    expect(vi.mocked(f.reader.getBlock).mock.calls.every(([n]) => n <= 8n)).toBe(true);
    await expect(
        f.history.synchronize({ fromBlock: 1n, toBlock: 10n, blockHash: hash(10) })
    ).rejects.toThrow(/future header read/);
    expect((await f.history.snapshot()).through?.number).toBe(8n);
});

it("does not publish an interrupted fragment when the recovery anchor changed", async () => {
    const f = fixture([interval(1, 7, [fragment(8, 0, 2)], "resume"), -32102, -32102], 10);
    await expect(f.history.synchronize({ fromBlock: 1n, toBlock: 10n })).rejects.toMatchObject({
        code: -32102,
    });
    expect((await f.history.snapshot()).through?.number).toBe(7n);
    expect(await f.store.pageAt(f.history.scope, 8n)).toBeUndefined();
    expect(f.requests).toHaveLength(3);
});

it.each(["forward", "backward"] as const)(
    "replans %s gaps filled by another session between staged cursor pages",
    async (direction) => {
        const forward = direction === "forward";
        const f = fixture(
            [
                forward ? interval(1, 3, [], "remaining") : interval(14, 16, [], "remaining"),
                interval(13, 13, [fragment(13)]),
                forward ? interval(4, 12) : interval(1, 12),
                ...(forward ? [interval(14, 16)] : []),
            ],
            16
        );
        const other = new PublicHistory({ ...f.options, source: "compact" });
        const first = await f.history.acquirePage(1n, 16n, { direction });
        await other.synchronize({ fromBlock: 13n, toBlock: 13n });
        const stream = forward
            ? f.history.pages(1n, 16n, {}, first)
            : f.history.pagesReverse(1n, 16n, {}, first);
        const ranges = [];
        const changed = [];
        for await (const page of stream) {
            ranges.push([page.fromBlock, page.block.number]);
            changed.push(...page.logs.map((log) => log.blockNumber));
        }
        expect(ranges).toEqual(
            forward
                ? [
                      [1n, 3n],
                      [4n, 12n],
                      [13n, 13n],
                      [14n, 16n],
                  ]
                : [
                      [14n, 16n],
                      [13n, 13n],
                      [1n, 12n],
                  ]
        );
        expect(changed).toEqual([13n]);
        expect((await f.history.snapshot()).through?.number).toBe(16n);
        expect(f.requests.some((r) => Object.hasOwn(r, "cursor"))).toBe(false);
    }
);

it.each([true, false])(
    "bounds status reads for exact compact endpoints with a chain tip method=%s",
    async (withTip) => {
        const f = fixture([interval(1, 8)], 10);
        if (withTip) f.reader.getLatestBlockNumber = async () => 8n;
        else Reflect.deleteProperty(f.reader, "getLatestBlockNumber");
        vi.mocked(f.reader.getBlock).mockImplementation(async (n) => {
            if (n > 8n) throw Error("future header read");
            return block(n);
        });
        const exact = { fromBlock: 1n, toBlock: 8n, blockHash: hash(8) };
        expect(await f.history.synchronize(exact)).toEqual(block(8n));
        await expect(f.history.synchronize({ ...exact, blockHash: hash(9) })).rejects.toThrow(
            /endpoint/
        );
        expect(f.requests).toEqual([
            { fromBlock: 1, toBlock: 8, direction: "forward", blockHash: hash(8) },
        ]);
        expect(vi.mocked(f.reader.getBlock).mock.calls.every(([height]) => height <= 8n)).toBe(
            true
        );
    }
);

it("observes one status per scan, keeps coverage and finality independent and caps finality at the index", async () => {
    const f = fixture([interval(1, 4, [], "next"), interval(5, 10)], 10, 12n);
    f.reader.getLatestBlockNumber = async () => 13n;
    f.reader.getBlockByTag = async (tag) => (tag === "finalized" ? block(12n) : null);
    await f.history.synchronize({ fromBlock: 1n, toBlock: 10n });
    expect(f.statusReads()).toBe(1);
    expect(await f.history.snapshot()).toMatchObject({
        verifiedFinalized: block(10n),
        indexedHead: block(10n),
        knownHead: block(13n),
    });
    await f.history.synchronize({ fromBlock: 1n, toBlock: 3n });
    expect((await f.history.snapshot()).indexedHead).toEqual(block(10n));
});

it("never promotes unknown native finality or a cached readable tip into a rollback checkpoint", async () => {
    const f = fixture([interval(1, 10)], 10);
    f.reader.getBlockByTag = async () => block(9n);
    await f.history.synchronize();
    expect((await f.history.snapshot()).verifiedFinalized).toBeUndefined();
    const { serializeRecord } = await import("../storage/codec");
    const old = await f.history.snapshot();
    const revision = old.revision + 1;
    await f.store.records.compareAndSwap(old.scopeKey, old.revision, {
        revision,
        data: serializeRecord({ ...old, revision, finalizedHead: block(10n) }),
    });
    const reopened = await f.history.snapshot();
    expect(reopened.verifiedFinalized).toBeUndefined();
    expect(reopened).not.toHaveProperty("finalizedHead");
    expect(reopened.through).toEqual(block(10n));
});

it("rejects a finalized claim whose header differs from the native tag and never stores it", async () => {
    const f = fixture([interval(1, 10)], 10, 8n);
    f.reader.getBlockByTag = async () => ({ ...block(8n), hash: hash(111) });
    await expect(f.history.synchronize()).rejects.toThrow(/finalized header mismatch/);
    expect((await f.history.snapshot()).verifiedFinalized).toBeUndefined();
    expect(f.requests).toEqual([]);
});

it("fills 150 old holes in one query, skipping retained logs only for this account", async () => {
    const f = fixture(
        [interval(100, 100, [fragment(100)]), interval(1, 299, [fragment(201), fragment(100)])],
        300
    );
    await f.history.acquirePage(100n, 100n, {});
    const discoveryRanges = Array.from({ length: 150 }, (_, i) => {
        const n = BigInt(2 * i + 2);
        return { fromBlock: n, block: block(n) };
    });
    const store = { readSnapshot: async () => ({ discoveryRanges }) } as unknown as WalletStore;
    const pages = [];
    for await (const { page } of priorityPages(f.history, store, {} as WalletScope, {
        lower: 1n,
        target: 299n,
        size: 256,
    }))
        pages.push(page);
    expect(f.requests.slice(1)).toEqual([{ fromBlock: 1, toBlock: 299, direction: "backward" }]);
    expect(pages).toHaveLength(1);
    expect(pages[0]!.logs.map((l) => l.blockNumber)).toEqual([201n]);
    const shared = await f.store.pageAt(f.history.scope, 100n);
    expect(shared?.logs.map((l) => l.blockNumber)).toEqual([100n, 201n]);
    expect((await f.history.snapshot()).through?.number).toBe(299n);
});

it("keeps a partially overlapping cache page intact during a joined refill", async () => {
    const f = fixture(
        [interval(1, 8, [fragment(2), fragment(6)]), interval(5, 12, [fragment(11), fragment(6)])],
        13
    );
    await f.history.acquirePage(1n, 8n, {});
    const discoveryRanges = [
        { fromBlock: 1n, block: block(4n) },
        { fromBlock: 6n, block: block(7n) },
        { fromBlock: 13n, block: block(13n) },
    ];
    const store = { readSnapshot: async () => ({ discoveryRanges }) } as unknown as WalletStore;
    const heights = [];
    for await (const { page } of priorityPages(f.history, store, {} as WalletScope, {
        lower: 5n,
        target: 12n,
        size: 256,
    }))
        heights.push(...page.logs.map((log) => log.blockNumber));
    expect(heights).toEqual([11n]);
    const cached = await f.store.pageAt(f.history.scope, 2n);
    expect(cached?.logs.map((log) => log.blockNumber)).toEqual([2n, 6n]);
    const snapshot = await f.history.snapshot();
    expect(snapshot.pages).toHaveLength(1);
    expect(snapshot.through?.number).toBe(12n);
});

it("authenticates compact discovery claims and deployment in one live numbered-header batch", async () => {
    const { compactHeads } = await import("./compact");
    const { client } = fixture([], 20, 10n);
    const reader = new TrustedProvider(client, protocol.context);
    vi.spyOn(reader, "getLatestBlockNumber").mockResolvedValue(25n);
    const headers = vi
        .spyOn(reader, "getDiscoveryHeaders")
        .mockImplementation(async (_, numbers) => ({
            blocks: numbers.map(block),
            finalized: block(10n),
        }));
    const options = { reader, protocol, protocolRpc: client.withReader(reader) };
    const heads = await compactHeads(options);
    expect(headers).toHaveBeenCalledWith(protocol.context, [20n, 25n, 10n], protocol);
    expect(heads.indexedHead).toEqual(block(20n));
    expect(heads.knownHead).toEqual(block(25n));
    expect(heads.verifiedFinalized).toEqual(block(10n));
    headers.mockResolvedValueOnce({
        blocks: [block(20n), block(25n), block(10n)],
        finalized: { ...block(10n), hash: hash(99) },
    });
    await expect(compactHeads(options)).rejects.toThrow(/finalized/);
    headers.mockResolvedValueOnce({
        blocks: [block(25n), block(20n), block(10n)],
        finalized: block(10n),
    });
    await expect(compactHeads(options)).rejects.toThrow(/canonical/);
});
