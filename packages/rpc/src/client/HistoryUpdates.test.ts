import { expect, it, vi } from "vitest";
import { block, setup, status, context, h } from "./ProtocolRpcClient-fixtures";
it("shares deployment status only within one combined public history page", async () => {
    const f = setup((method) =>
        method === "invisi_getStatus"
            ? status()
            : method === "invisi_getNoteUpdates"
              ? { blockHash: h(10), notes: [] }
              : []
    );
    const first = await f.client.getHistoryUpdates(context, { fromBlock: 1n, toBlock: 10n });
    expect(first.notes.notes).toEqual([]);
    expect(first.credits.transitions).toEqual([]);
    expect(f.requests.filter((r) => r.method === "invisi_getStatus")).toHaveLength(1);
    await f.client.getHistoryUpdates(context, { fromBlock: 1n, toBlock: 10n });
    expect(f.requests.filter((r) => r.method === "invisi_getStatus")).toHaveLength(2);
});
it("fails the combined history read if either stream has a different canonical anchor", async () => {
    const f = setup((method) =>
        method === "invisi_getStatus"
            ? status()
            : method === "invisi_getNoteUpdates"
              ? { blockHash: h(99), notes: [] }
              : []
    );
    await expect(
        f.client.getHistoryUpdates(context, { fromBlock: 1n, toBlock: 10n })
    ).rejects.toThrow("anchor mismatch");
});
it("rejects a reorg after stream acquisition instead of reusing its canonical fence", async () => {
    const f = setup((method) =>
        method === "invisi_getStatus"
            ? status()
            : method === "invisi_getNoteUpdates"
              ? { blockHash: h(10), notes: [] }
              : []
    );
    let calls = 0;
    f.reader.getBlock.mockImplementation(async () => ({
        number: 10n,
        hash: ++calls >= 3 ? h(999) : h(10),
        parentHash: h(9),
        timestamp: 123n,
    }));
    await expect(
        f.client.getHistoryUpdates(context, { fromBlock: 1n, toBlock: 10n })
    ).rejects.toThrow("block changed");
    expect(calls).toBeGreaterThanOrEqual(3);
});
it("rejects individually valid streams acquired from different canonical snapshots", async () => {
    const f = setup((method, params) =>
        method === "invisi_getStatus"
            ? status()
            : method === "invisi_getNoteUpdates"
              ? { blockHash: (params[0] as { blockHash: string }).blockHash, notes: [] }
              : []
    );
    let reads = 0;
    f.reader.getBlock.mockImplementation(async (number) => ({
        number,
        hash: ++reads % 2 ? h(9) : h(109),
        parentHash: h(8),
        timestamp: 123n,
    }));
    await expect(
        f.client.getHistoryUpdates(context, { fromBlock: 1n, toBlock: 9n })
    ).rejects.toThrow("history stream anchors differ");
});

it.each(["same reader", "different reader", "different fork"] as const)(
    "reuses authenticated head observations with %s",
    async (mode) => {
        const reader = {
            getBlock: vi.fn(async () => block),
            getTrustedLatestBlock: vi.fn(async () =>
                mode === "different fork"
                    ? { ...block, hash: h(999) }
                    : { ...block, number: block.number + 1n, parentHash: block.hash, hash: h(11) }
            ),
            isKnownRoot: async () => true,
        };
        const { client, requests } = setup(() => status(), { reader });
        const observation = client.getHistoryHeads(
            context,
            mode === "different reader" ? { ...reader } : reader
        );
        if (mode === "different reader") {
            await expect(observation).resolves.toBeUndefined();
            expect(requests).toHaveLength(0);
            return;
        }
        if (mode === "different fork") {
            await expect(observation).rejects.toThrow("indexed and live heads disagree");
        } else {
            await expect(observation).resolves.toMatchObject({
                indexedHead: block,
                knownHead: { number: 11n, hash: h(11) },
            });
        }
        expect(requests.map((request) => request.method)).toEqual(["invisi_getStatus"]);
        expect(reader.getBlock.mock.calls).toHaveLength(1);
        expect(reader.getTrustedLatestBlock).toHaveBeenCalledOnce();
    }
);
