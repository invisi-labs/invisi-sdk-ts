import { expect, it } from "vitest";
import { keccak256, Transaction, Wallet } from "ethers";
import type { Hex } from "@invisi-labs/primitives";
import { poseidonHash, TREE_DEPTH } from "@invisi-labs/primitives";
import { Protocol } from "../bindings/client/Protocol";
import { ProtocolRpcClient } from "./ProtocolRpcClient";
import { chain } from "./TrustedProvider-history-fixtures";
import { TrustedProvider } from "./TrustedProvider";
import { context, deployment, h, status } from "./ProtocolRpcClient-fixtures";

const code = "0x6000";
const runtimeCodeHash = keccak256(code) as Hex;
const pins = { ...deployment, protocol: { ...deployment.protocol, runtimeCodeHash } };
const [first, second, last] = chain(3, 8n);
const wire = (n: number, pair: typeof last) => ({
    number: n,
    timestamp: 123,
    hash: pair!.headerHash as Hex,
    parentHash: pair!.header.parentHash,
});
const index = wire(9, second);
const block = { ...wire(10, last), number: 10n, timestamp: 123n };

async function paths() {
    let root = BigInt(await poseidonHash([1n, 2n]));
    for (let i = 1; i < TREE_DEPTH; i++) root = BigInt(await poseidonHash([root, 0n]));
    const anchor = { treeId: 1, root: h(root), leafCount: 2, block: wire(8, first) };
    const inputs = [0, 1].map((leafIndex) => ({
        treeId: 1n,
        leafIndex,
        commitment: h(leafIndex + 1),
    }));
    return { anchor, inputs };
}

type Call = { method: string; id: number; params: any[] };
type Alter = (rows: any[], batch: Call[]) => any[];
async function service(alter: Alter = (rows) => rows) {
    const { anchor, inputs } = await paths();
    const requests: Call[][] = [];
    const batches: Call[][] = [];
    const metadata = {
        ...status(),
        deployment: {
            ...status().deployment,
            protocol: { ...status().deployment.protocol, runtimeCodeHash },
        },
        indexedHead: index,
    };
    const fetch: typeof globalThis.fetch = async (url, init) => {
        expect(String(url)).toBe("https://rpc.example/v1/chains/31337");
        const body = JSON.parse(String(init!.body));
        const group: Call[] = Array.isArray(body) ? body : [body];
        requests.push(group);
        if (Array.isArray(body)) batches.push(group);
        const rows = group.map(({ method, params, id }) => {
            const [req, i] = params;
            let result;
            if (method === "invisi_getStatus") result = metadata;
            else if (method === "invisi_getRoots")
                result = [{ ...anchor, block: index, leafCount: 1, root: h(99) }, anchor];
            else if (method === "invisi_getMembership")
                result = {
                    anchor,
                    leafIndex: i,
                    commitment: inputs[i]!.commitment,
                    siblings: [h(2 - i), ...Array(TREE_DEPTH - 1).fill(h(0))],
                };
            else if (req.kind === "header")
                result = {
                    ...metadata,
                    ...(req.block === "0x8"
                        ? first
                        : req.block === "0x9" || req.block === "finalized"
                          ? second
                          : last),
                };
            else result = { ...metadata, data: req.kind === "code" ? code : h(1) };
            return { jsonrpc: "2.0", id, result };
        });
        const changed = alter(rows, group);
        return Response.json(Array.isArray(body) ? changed.reverse() : changed[0]);
    };
    const client = new ProtocolRpcClient({
        url: "https://rpc.example/v1",
        deployment: pins,
        fetch,
    });
    const reader = new TrustedProvider(client, context);
    return { reader, requests, batches, inputs, anchor, client: client.withReader(reader), fetch };
}

it("sends at most 20 compact paths per POST, pins the highest leaf across chunks and fences every anchor live", async () => {
    const f = await service();
    const inputs = [...Array(40).fill(f.inputs[0]), f.inputs[1]!, f.inputs[0]!];
    const proofs = await f.client.compactMembershipProvider().getMemberships!(
        context,
        inputs,
        block
    );
    expect(proofs.map((p) => p.leafIndex)).toEqual(inputs.map((i) => i.leafIndex));
    expect(f.batches.map((g) => g.length)).toEqual([20, 20, 2, 3]);
    expect(
        f.batches
            .slice(0, -1)
            .flat()
            .every((c) => c.method === "invisi_getMembership" && c.params[2] === f.anchor.root)
    ).toBe(true);
    expect(f.requests.flat().filter((c) => c.method === "invisi_getRoots")).toHaveLength(1);
    expect(
        f.batches
            .at(-1)!
            .map((c) => c.params[0].block)
            .sort()
    ).toEqual(["0x8", "0x9", "0xa"]);
});

it("keeps standalone and different-publisher reads ungrouped", async () => {
    const f = await service();
    await f.client.getMemberships(context, f.inputs, block);
    const other = new ProtocolRpcClient({
        deployment: pins,
        url: "https://rpc.example/v1",
        fetch: f.fetch,
        reader: f.reader,
    });
    await other.compactMembershipProvider().getMemberships!(context, f.inputs, block);
    expect(f.batches).toHaveLength(0);
    expect(f.requests.flat().filter((c) => c.method === "invisi_getMembership")).toHaveLength(4);
});

it.each(["duplicate", "missing", "unknown", "crossed", "error", "ambiguous", "sibling", "fork"])(
    "rejects %s compact results as one unit",
    async (failure) => {
        const f = await service((rows, group) => {
            if (group[0]!.method === "invisi_getMembership") {
                if (failure === "duplicate") rows[1].id = rows[0].id;
                if (failure === "missing") rows.pop();
                if (failure === "unknown") rows[0].id = 999;
                if (failure === "crossed")
                    [rows[0].result, rows[1].result] = [rows[1].result, rows[0].result];
                if (failure === "error")
                    rows[1] = {
                        jsonrpc: "2.0",
                        id: rows[1].id,
                        error: { code: -32000, message: "secret" },
                    };
                if (failure === "ambiguous") rows[0].error = { code: 5, message: "secret" };
                if (failure === "sibling") rows[1].result.siblings[0] = h(123);
            }
            if (failure === "fork" && group.length === 3)
                Object.assign(rows[0].result, chain(1, 9n, "0x01")[0]);
            return rows;
        });
        await expect(
            f.client.compactMembershipProvider().getMemberships!(context, f.inputs, block)
        ).rejects.toThrow(/membership|batch|Protocol RPC/i);
    }
);

it("batches deployment-bound live discovery and selected note facts in order", async () => {
    const f = await service((rows, group) => {
        group.forEach((r, i) => {
            if (r.params[0]?.kind === "call" && r.params[0].data.length > 10)
                rows[i].result.data = h(BigInt("0x" + r.params[0].data.slice(-64)) % 2n);
        });
        return rows;
    });
    const heads = await f.reader.getDiscoveryHeaders(
        context,
        [10n, 8n],
        new Protocol({ deployment: pins })
    );
    expect(heads.finalized?.number).toBe(9n);
    expect(heads.blocks.map((b) => b.number)).toEqual([10n, 8n]);
    const ids = Array.from({ length: 25 }, (_, i) => h(i));
    const expected = ids.map((_, i) => i % 2 === 1);
    const facts = await f.reader.previewNoteFacts(context, [{ treeId: 1n, root: h(1) }], ids);
    expect(facts).toEqual({ block, known: [true], spent: expected });
    expect(await f.reader.getCompactSpent(context, ids, block)).toEqual(expected);
    expect(f.batches.map((b) => b.length)).toEqual([5, 20, 7, 20, 5]);
    expect(
        f.batches
            .slice(1)
            .flat()
            .every((r) => r.params[0].block === "0xa")
    ).toBe(true);
});

it.each(["reorg", "runtime", "boolean", "pins", "word"])(
    "rejects %s before returning preview facts",
    async (failure) => {
        const f = await service((rows, group) => {
            if (group.length === 2) {
                if (failure === "runtime") rows[0].result.data = "0x6012";
                if (failure === "boolean") rows[1].result.data = h(2);
                if (failure === "word") rows[1].result.data = "0x01";
                if (failure === "pins") rows[0].result.protocolVersion = "2";
            }
            if (failure === "reorg" && group[0]!.params[0].block === "0xa" && group.length === 1)
                Object.assign(rows[0].result, chain(1, 10n, "0x01")[0]);
            return rows;
        });
        await expect(f.reader.previewNoteFacts(context, [], [h(1)])).rejects.toThrow();
    }
);

it("binds lazy transaction-wide gas to a mined signed envelope and the scanned block", async () => {
    const wallet = new Wallet("0x" + "01".repeat(32));
    const tx = Transaction.from(
        await wallet.signTransaction({
            type: 2,
            chainId: 31337,
            nonce: 0,
            to: context.protocolAddress,
            value: 0,
            gasLimit: 21000,
            maxFeePerGas: 3,
            maxPriorityFeePerGas: 1,
        })
    );
    const id = tx.hash as Hex;
    const transaction = {
        hash: id,
        type: "0x2",
        chainId: "0x7a69",
        nonce: "0x0",
        gas: "0x5208",
        to: tx.to,
        value: "0x0",
        input: "0x",
        maxFeePerGas: "0x3",
        maxPriorityFeePerGas: "0x1",
        accessList: [],
        r: "0x" + BigInt(tx.signature!.r).toString(16),
        s: "0x" + BigInt(tx.signature!.s).toString(16),
        v: "0x" + tx.signature!.yParity.toString(16),
    };
    const receipt = {
        transactionHash: id,
        blockNumber: "0xa",
        blockHash: block.hash,
        status: "0x1",
        gasUsed: "0x5208",
        effectiveGasPrice: "0x2",
    };
    let transactionFrom = wallet.address;
    const f = await service((rows) => {
        Object.assign(rows[0].result, { transaction, transactionFrom, pending: false });
        Object.assign(rows[1].result, { receipt });
        return rows;
    });
    const get = () => f.reader.getTransactionGas(id, block);
    expect(await get()).toEqual({ payer: wallet.address, cost: 42000n });
    expect(f.batches[0]!.map((r) => r.params[0].kind)).toEqual(["transaction", "receipt"]);
    await expect(f.reader.getTransactionGas(id, { ...block, hash: h(1) })).rejects.toThrow();
    receipt.effectiveGasPrice = "0x4";
    await expect(get()).rejects.toThrow();
    receipt.effectiveGasPrice = "0x2";
    transactionFrom = context.protocolAddress;
    await expect(get()).rejects.toThrow();
    transactionFrom = wallet.address;
    transaction.value = "0x1";
    await expect(get()).rejects.toThrow();
});

it.each(["runtime", "version", "header"])(
    "rejects invalid discovery %s in a mixed read batch",
    async (failure) => {
        const f = await service((rows) => {
            if (failure === "runtime") rows[3].result.data = "0x6001";
            if (failure === "version") rows[4].result.data = h(2);
            if (failure === "header") rows[2].result.headerHash = h(99);
            return rows;
        });
        await expect(
            f.reader.getDiscoveryHeaders(context, [10n, 8n], new Protocol({ deployment: pins }))
        ).rejects.toThrow();
    }
);
