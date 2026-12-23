import { it, expect } from "vitest";
import { context, deployment, h, setup } from "./ProtocolRpcClient-fixtures";
import type { EventsRequest, EventsInterval } from "../queries/events";
import { TrustedProvider } from "./TrustedProvider";

const range = { fromBlock: 1n, toBlock: 10n, direction: "forward" } as const;
function fragment(height = 5, part = 0, parts = 1) {
    return {
        height,
        hash: h(height),
        parentHash: h(height - 1),
        timestamp: 100,
        part,
        parts,
        transactions: [
            {
                txHash: h(height * 100 + part),
                txIndex: part,
                changes: [
                    {
                        name: "CreditRevoked",
                        emitter: context.protocolAddress,
                        logIndex: part,
                        args: {
                            grantId: String((1n << 128n) - 1n),
                            token: "0x" + "00".repeat(20),
                            owner: context.protocolAddress,
                            feeRecipient: "0x" + "00".repeat(20),
                            feeAmount: "0",
                        },
                    },
                ],
            },
        ],
    };
}
function response(
    from: number | null,
    through = 10,
    blocks = [fragment()],
    nextCursor: string | null = null,
    direction = "forward"
) {
    return {
        compactVersion: 1,
        chainId: String(context.chainId),
        protocolAddress: context.protocolAddress,
        direction,
        covered: from === null ? null : { from, through, endHash: h(through) },
        blocks,
        nextCursor,
    };
}
async function collect(stream: AsyncGenerator<EventsInterval>) {
    const intervals: EventsInterval[] = [];
    for await (const interval of stream) intervals.push(interval);
    return intervals;
}
it("routes a million-height request and retains clipped empty coverage without chain calls", async () => {
    const { client, requests, reader } = setup(() => response(1, 999_997, []));
    const pages = await collect(client.scanEvents(context, { ...range, toBlock: 1_000_000n }));
    expect(pages).toEqual([
        { covered: { from: 1n, through: 999_997n, endHash: h(999_997) }, blocks: [] },
    ]);
    expect(requests[0]).toMatchObject({
        method: "invisi_getEvents",
        params: [{ fromBlock: 1, toBlock: 1_000_000, direction: "forward" }],
    });
    expect(reader.getBlock).not.toHaveBeenCalled();
    const lagging = setup(() => response(null, 0, []));
    expect(await collect(lagging.client.scanEvents(context, range))).toEqual([]);
});
it("rejects invalid or unsafe bounds and options before sending", async () => {
    const { client, requests } = setup(() => null);
    for (const bad of [
        { fromBlock: 0n },
        { fromBlock: -1n },
        { fromBlock: 11n },
        { toBlock: 1_000_001n },
        { fromBlock: 2n ** 53n, toBlock: 2n ** 53n },
        { fromBlock: 1 },
        { direction: "next" },
        { cursor: "" },
        { cursor: null },
        { blockHash: null },
        { blockHash: h(0) },
        { other: 1 },
    ])
        await expect(
            client.getEvents(context, { ...range, ...bad } as EventsRequest)
        ).rejects.toMatchObject({ kind: "validation" });
    await expect(client.getEvents({ ...context, chainId: 1n }, range)).rejects.toThrow(/context/);
    expect(requests).toHaveLength(0);
});
it.each(["forward", "backward"] as const)(
    "assembles mixed complete and partial heights %s with fixed cursor bounds",
    async (direction) => {
        const forward = direction === "forward";
        const pages = [
            response(
                forward ? 1 : 6,
                forward ? 4 : 10,
                [fragment(forward ? 4 : 6), fragment(5, 0, 3)],
                "a",
                direction
            ),
            response(null, 0, [fragment(5, 1, 3)], "b", direction),
            response(forward ? 5 : 1, forward ? 10 : 5, [fragment(5, 2, 3)], null, direction),
        ];
        const { client, requests } = setup(() => pages.shift());
        const result = await collect(
            client.scanEvents(context, { ...range, direction, blockHash: h(10) })
        );
        expect(result.map((p) => p.blocks.map((b) => b.height))).toEqual([
            [forward ? 4n : 6n],
            [5n],
        ]);
        expect(result[1]!.blocks[0]!.transactions.map((t) => t.txIndex)).toEqual([0, 1, 2]);
        expect(result[1]!.blocks[0]!.transactions[0]!.changes[0]!.args.grantId).toEqual(
            (1n << 128n) - 1n
        );
        expect(requests.map((r) => r.params[0])).toEqual(
            [undefined, "a", "b"].map((cursor) => ({
                fromBlock: 1,
                toBlock: 10,
                direction,
                blockHash: h(10),
                ...(cursor ? { cursor } : {}),
            }))
        );
    }
);
it("keeps backward automatic bounds unchanged after a clipped first fragment", async () => {
    const pages = [
        response(null, 0, [fragment(8, 0, 2)], "next", "backward"),
        response(1, 8, [fragment(8, 1, 2)], null, "backward"),
    ];
    const { client, requests } = setup(() => pages.shift());
    const result = await collect(client.scanEvents(context, { ...range, direction: "backward" }));
    expect(result[0]?.covered.through).toEqual(8n);
    expect(requests[1]?.params).toEqual([
        { fromBlock: 1, toBlock: 10, direction: "backward", cursor: "next" },
    ]);
});
it("validates the active registry before protocol deployment and rejects cross-emitter aliases", async () => {
    const registry = { ...deployment.protocol, address: "0x" + "33".repeat(20), fromBlock: 0n };
    const block = fragment(1);
    const tx = block.transactions[0]!;
    Object.assign(tx.changes[0]!, {
        name: "ReceivingKeysSet",
        emitter: registry.address,
        args: {
            walletIdentity: h(22),
            viewingPublicKey: "0x0001",
            clueKey: h(23),
            nextNonce: "18446744073709551615",
        },
    });
    const { client } = setup(() => response(0, 1, [block]), {
        deployment: { ...deployment, registry },
    });
    await expect(client.getEvents(context, { ...range, fromBlock: 0n })).resolves.toMatchObject({
        covered: { from: 0n },
    });
    tx.changes[0]!.name = "CreditRevoked";
    await expect(client.getEvents(context, { ...range, fromBlock: 0n })).rejects.toThrow(
        /event name/
    );
});
it("checks deployment, version, coverage, event ABI, ordering, anchors, limits and continuation integrity", async () => {
    const b = fragment(),
        tx = b.transactions[0]!,
        change = tx.changes[0]!;
    const valid = response(1);
    for (const bad of [
        { chainId: "1" },
        { chainId: Number(context.chainId) },
        { protocolAddress: "0x" + "22".repeat(20) },
        { compactVersion: 2 },
        { direction: "backward" },
        { covered: null },
        { covered: { from: 2, through: 10, endHash: h(10) } },
        { covered: { from: 1, through: 10, endHash: h(11) } },
        { blocks: null },
        { nextCursor: "" },
        { blocks: [fragment(5, 0, 2)] },
        { blocks: [fragment(5, 1, 2)] },
        { blocks: [fragment(5), fragment(4)] },
        { blocks: [fragment(11)] },
        { blocks: [{ ...b, height: "5" }] },
        { blocks: [{ ...b, transactions: [] }] },
        { blocks: [{ ...b, transactions: [tx, tx] }] },
        { blocks: [{ ...b, transactions: [{ ...tx, changes: [change, change] }] }] },
        {
            blocks: [
                {
                    ...b,
                    transactions: [
                        { ...tx, changes: [{ ...change, args: { ...change.args, grantId: 1 } }] },
                    ],
                },
            ],
        },
        {
            blocks: [
                {
                    ...b,
                    transactions: [
                        {
                            ...tx,
                            changes: [{ ...change, args: { ...change.args, feeAmount: "00" } }],
                        },
                    ],
                },
            ],
        },
        {
            blocks: [
                {
                    ...b,
                    transactions: [
                        { ...tx, changes: [{ ...change, emitter: "0x" + "22".repeat(20) }] },
                    ],
                },
            ],
        },
        { blocks: Array(2049).fill(b) },
    ]) {
        const { client } = setup(() => ({ ...valid, ...bad }));
        await expect(
            client.getEvents(context, { ...range, blockHash: h(10) })
        ).rejects.toMatchObject({ kind: "validation" });
    }
    for (const sequence of [
        [response(1, 4, [], "a"), response(5, 10, [fragment(5, 1, 2)])],
        [response(1, 4, [], "a"), response(6, 10, [])],
        [response(1, 4, [], "a"), response(5, 6, [], "b"), response(7, 8, [], "a")],
        [response(1, 4, [fragment(5, 0, 2)], "a"), response(5, 10, [])],
        [
            response(1, 4, [fragment(5, 0, 2)], "a"),
            response(5, 10, [{ ...fragment(5, 1, 2), timestamp: 999 }]),
        ],
        [response(1, 4, [fragment(5, 0, 3)], "a"), response(5, 10, [fragment(5, 2, 3)])],
    ]) {
        const { client } = setup(() => sequence.shift());
        await expect(collect(client.scanEvents(context, range))).rejects.toMatchObject({
            kind: "validation",
        });
    }
});
it.each([-32101, -32102, -32103, -32104, -32601])(
    "propagates compact error %i without retry or downgrade",
    async (code) => {
        let calls = 0;
        const { client } = setup(() => null, {
            fetch: async () => {
                calls++;
                return new Response(
                    JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code, message: "hidden" } })
                );
            },
        });
        await expect(collect(client.scanEvents(context, range))).rejects.toMatchObject({
            kind: "rpc",
            code,
        });
        expect(calls).toBe(1);
    }
);
it("only binds automatic compact history to the pinned publisher and its reader clones", () => {
    const { client } = setup(() => null);
    const trusted = new TrustedProvider(client, context);
    expect(trusted.trustsCompactEvents(client.withReader(trusted))).toBe(true);
    expect(trusted.trustsCompactEvents(setup(() => null).client)).toBe(false);
});

it("rejects a split height exceeding the aggregate fragment buffer before yielding coverage", async () => {
    const { completeEvents } = await import("../queries/events");
    const first = fragment(1, 0, 2),
        second = fragment(1, 1, 2);
    const pages = [response(null, 0, [first], "second"), response(1, 10, [second])];
    const { client } = setup(() => pages.shift());
    const limit = new TextEncoder().encode(JSON.stringify(first)).byteLength;
    await expect(
        collect(completeEvents(range, (query) => client.getEvents(context, query), limit))
    ).rejects.toThrow(/fragment buffer limit/);
});

it("aborts a partial height when fetch returns after cancellation", async () => {
    const controller = new AbortController();
    const { client, requests } = setup(() => {
        controller.abort();
        return response(null, 0, [fragment(1, 0, 2)], "next");
    });
    await expect(
        collect(client.scanEvents(context, range, { signal: controller.signal }))
    ).rejects.toMatchObject({ kind: "aborted" });
    expect(requests).toHaveLength(1);
});

it("binds adjacent event parents to empty-height coverage in both directions and across partial pages", async () => {
    const bad = { ...fragment(5), parentHash: h(99) };
    const split = { ...fragment(5, 0, 2), parentHash: h(99) };
    const cases = [
        [response(1, 4, [], "a"), response(5, 10, [bad])],
        [response(1, 4, [split], "a")],
        [response(1, 4, [], "a"), response(null, 0, [split], "b")],
        [response(5, 10, [bad], "a", "backward"), response(1, 4, [], null, "backward")],
        [
            response(5, 10, [bad], "a", "backward"),
            response(null, 0, [fragment(4, 0, 2)], "b", "backward"),
        ],
    ];
    for (const pages of cases) {
        const direction = pages[0]!.direction as "backward" | "forward";
        const { client } = setup(() => pages.shift());
        await expect(collect(client.scanEvents(context, { ...range, direction }))).rejects.toThrow(
            /parent hash/
        );
    }
});
it("rejects unknown compact v1 fields, repeated block hashes, and log indices beyond uint32", async () => {
    const b = fragment(),
        tx = b.transactions[0]!,
        change = tx.changes[0]!;
    for (const bad of [
        { extra: 1 },
        { covered: { ...response(1).covered, extra: 1 } },
        { blocks: [{ ...b, extra: 1 }] },
        { blocks: [{ ...b, transactions: [{ ...tx, extra: 1 }] }] },
        { blocks: [{ ...b, transactions: [{ ...tx, changes: [{ ...change, extra: 1 }] }] }] },
        {
            blocks: [
                { ...b, transactions: [{ ...tx, changes: [{ ...change, logIndex: 2 ** 32 }] }] },
            ],
        },
        { blocks: [b, { ...fragment(7), hash: b.hash }] },
    ]) {
        const { client } = setup(() => ({ ...response(1), ...bad }));
        await expect(client.getEvents(context, range)).rejects.toMatchObject({
            kind: "validation",
        });
    }
    const pages = [
        response(1, 5, [b], "more"),
        response(6, 10, [{ ...fragment(7), hash: b.hash }]),
    ];
    const { client } = setup(() => pages.shift());
    await expect(collect(client.scanEvents(context, range))).rejects.toThrow(/repeated block hash/);
});

function recoveryFixture(answers: (ReturnType<typeof response> | string)[]) {
    const requests: Record<string, unknown>[] = [];
    const { client } = setup(() => null, {
        fetch: async (_url: string, init: RequestInit) => {
            const { id, params } = JSON.parse(String(init.body));
            requests.push(params[0]);
            const result = answers.shift();
            const reply =
                typeof result === "string"
                    ? {
                          error: {
                              code: -32102,
                              message: "hidden",
                              ...(result ? { data: { reason: result } } : {}),
                          },
                      }
                    : { result };
            return Response.json({ jsonrpc: "2.0", id, ...reply });
        },
    });
    return { client, requests };
}

it.each(["forward", "backward"] as const)(
    "rechecks the delivered anchor and replays only the unfinished gap %s",
    async (direction) => {
        const forward = direction === "forward",
            end = forward ? 4 : 10,
            lo = forward ? 5 : 1,
            hi = forward ? 10 : 5;
        const { client, requests } = recoveryFixture([
            response(forward ? 1 : 6, end, [fragment(5, 0, 2)], "next", direction),
            "CURSOR_INVALID",
            response(end, end, [], null, direction),
            response(null, 0, [fragment(5, 0, 2)], "next", direction),
            response(lo, hi, [fragment(5, 1, 2)], null, direction),
        ]);
        const intervals = await collect(
            client.scanEvents(context, { ...range, direction, blockHash: h(10) })
        );
        expect(requests.slice(2)).toEqual([
            { fromBlock: end, toBlock: end, direction, blockHash: h(end) },
            { fromBlock: lo, toBlock: hi, direction, blockHash: h(hi) },
            { fromBlock: lo, toBlock: hi, direction, blockHash: h(hi), cursor: "next" },
        ]);
        expect(intervals.map((x) => x.blocks.map((b) => b.transactions.length))).toEqual([[], [2]]);
    }
);
it.each(["", "CURSOR_INVALID", "ANCHOR_MISMATCH", "untrusted"])(
    "bounds restarts and refuses mismatched anchors (%s)",
    async (reason) => {
        const partial = response(null, 0, [fragment(1, 0, 2)], "same");
        const { client, requests } = recoveryFixture([
            partial,
            reason,
            partial,
            reason,
            partial,
            reason,
        ]);
        await expect(collect(client.scanEvents(context, range))).rejects.toMatchObject({
            kind: "rpc",
            code: -32102,
            reason: reason === "untrusted" ? "UNKNOWN" : reason || undefined,
        });
        expect(requests).toHaveLength(!reason || reason === "CURSOR_INVALID" ? 6 : 2);
    }
);
