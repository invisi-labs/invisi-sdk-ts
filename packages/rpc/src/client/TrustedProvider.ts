import { sameCanonicalBlock } from "@invisi-labs/protocol";
import type { Address, Hex } from "@invisi-labs/primitives";
import { encodeRlp, toBeHex } from "ethers/utils";
import { getAddress } from "ethers/address";
import { Interface } from "ethers/abi";
import { keccak256 } from "ethers/crypto";
import type {
    CanonicalBlock,
    CanonicalReceipt,
    ChainReader,
    DeploymentContext,
    FinalityTag,
} from "@invisi-labs/protocol";
import { invisiCoreAbi } from "@invisi-labs/protocol/contracts";
import { ProtocolRpcClient } from "./ProtocolRpcClient";
import { ProtocolRpcError } from "../transport/errors";
const abi = /* @__PURE__ */ new Interface(invisiCoreAbi);
function check(value: unknown, message: string): asserts value {
    if (!value) throw Error(message);
}
function word(value: unknown): Hex {
    check(typeof value === "string" && /^0x[0-9a-fA-F]{64}$/.test(value), "invalid trusted hash");
    return value.toLowerCase() as Hex;
}
function bytes(value: unknown): Hex {
    check(
        typeof value === "string" && /^0x(?:[0-9a-fA-F]{2})*$/.test(value),
        "invalid trusted bytes"
    );
    return value as Hex;
}
function booleanWord(value: unknown) {
    const n = BigInt(word(value));
    check(n === 0n || n === 1n, "noncanonical trusted boolean");
    return n === 1n;
}
function quantity(value: unknown): bigint {
    check(
        typeof value === "string" && /^0x(?:0|[1-9a-fA-F][0-9a-fA-F]*)$/.test(value),
        "invalid trusted quantity"
    );
    return BigInt(value);
}
function blockTag(value: bigint | FinalityTag): string {
    if (typeof value === "string") {
        check(["latest", "safe", "finalized"].includes(value), "invalid block tag");
        return value;
    }
    check(value >= 0n && value < 1n << 63n, "invalid block number");
    return "0x" + value.toString(16);
}
function header(raw: unknown, hash: unknown): CanonicalBlock {
    check(raw && typeof raw === "object", "invalid trusted header");
    const h = raw as Record<string, unknown>;
    const fixed: [string, number][] = [
        ["parentHash", 32],
        ["sha3Uncles", 32],
        ["miner", 20],
        ["stateRoot", 32],
        ["transactionsRoot", 32],
        ["receiptsRoot", 32],
        ["logsBloom", 256],
    ];
    const fields: string[] = fixed.map(([name, length]) => {
        const v = bytes(h[name]);
        check(v.length === 2 + length * 2, "invalid trusted header field");
        return v;
    });
    const integer = (value: unknown) => {
        const v = quantity(value);
        return v === 0n ? "0x" : toBeHex(v);
    };
    for (const name of ["difficulty", "number", "gasLimit", "gasUsed", "timestamp"])
        fields.push(integer(h[name]));
    fields.push(bytes(h.extraData), word(h.mixHash));
    const nonce = bytes(h.nonce);
    check(nonce.length === 18, "invalid trusted header nonce");
    fields.push(nonce);
    let gap = false;
    for (const [name, isInteger] of [
        ["baseFeePerGas", true],
        ["withdrawalsRoot", false],
        ["blobGasUsed", true],
        ["excessBlobGas", true],
        ["parentBeaconBlockRoot", false],
        ["requestsHash", false],
        ["slotNumber", true],
    ] as const) {
        if (h[name] === undefined || h[name] === null) {
            gap = true;
            continue;
        }
        check(!gap, "invalid trusted header fork fields");
        fields.push(isInteger ? integer(h[name]) : word(h[name]));
    }
    const computed = keccak256(encodeRlp(fields));
    check(computed === word(hash), "invalid trusted header hash");
    const number = quantity(h.number),
        timestamp = quantity(h.timestamp);
    check(number < 1n << 64n && timestamp < 1n << 64n, "invalid trusted header number");
    return { number, hash: word(hash), parentHash: word(h.parentHash), timestamp };
}
/** Trusts the explicitly pinned Protocol RPC publisher for chain facts. No Ethereum endpoint is used. */
export class TrustedProvider implements ChainReader {
    readonly #read: (request: unknown) => Promise<Record<string, unknown>>;
    readonly #scope: DeploymentContext;
    readonly #client: ProtocolRpcClient;
    /** @internal Compact discovery is automatic only for the same trusted publisher. */
    trustsCompactEvents(client: ProtocolRpcClient): boolean {
        return this.#client.sharesPublisher(client);
    }
    readonly #readHeaders: (
        from: number,
        to: number
    ) => Promise<Record<string, unknown> | undefined>;
    readonly #readBatch: (requests: readonly unknown[]) => Promise<Record<string, unknown>[]>;
    constructor(client: ProtocolRpcClient, scope: DeploymentContext) {
        this.#scope = { ...scope };
        this.#client = client;
        this.#read = client.trustedChainState(this.#scope);
        this.#readBatch = client.trustedChainStateBatch(this.#scope);
        this.#readHeaders = client.trustedBlockHeaders(this.#scope);
    }
    private context(scope: DeploymentContext) {
        check(
            scope.chainId === this.#scope.chainId &&
                scope.protocolAddress.toLowerCase() === this.#scope.protocolAddress.toLowerCase(),
            "trusted provider context mismatch"
        );
    }
    async getBlockByTag(tag: FinalityTag): Promise<CanonicalBlock | null> {
        const r = await this.#read({ kind: "header", block: blockTag(tag) });
        return r.header == null ? null : header(r.header, r.headerHash);
    }
    async getBlock(number: bigint): Promise<CanonicalBlock> {
        const r = await this.#read({ kind: "header", block: blockTag(number) });
        const b = header(r.header, r.headerHash);
        check(b.number === number, "trusted header number mismatch");
        return b;
    }
    /** Historical consecutive reads use indexed full headers; single reads remain live.
     * Heights above MAX_SAFE_INTEGER use the live hexadecimal transport without rounding.
     */
    async getBlocks(numbers: readonly bigint[]): Promise<CanonicalBlock[]> {
        for (const number of numbers)
            check(
                typeof number === "bigint" && number >= 0n && number < 1n << 63n,
                "invalid block number"
            );
        const consecutive = numbers.every(
            (number, index) => index === 0 || number === numbers[index - 1]! + 1n
        );
        const historical =
            consecutive && numbers.every((number) => number <= BigInt(Number.MAX_SAFE_INTEGER));
        if (!historical) return this.getCanonicalBlocks(numbers);
        const blocks: CanonicalBlock[] = [];
        for (let offset = 0; offset < numbers.length; offset += 256) {
            const chunk = numbers.slice(offset, offset + 256);
            const result = await this.#readHeaders(
                Number(chunk[0]),
                Number(chunk[chunk.length - 1])
            );
            // Restart all reads after an explicit unavailable-history response.
            // Mixing earlier historical chunks with a later live fork is unsafe.
            if (result === undefined) return this.getCanonicalBlocks(numbers);
            const range = result.range as Record<string, unknown> | null;
            check(
                range &&
                    range.fromBlock === Number(chunk[0]) &&
                    range.toBlock === Number(chunk[chunk.length - 1]),
                "trusted header range mismatch"
            );
            check(
                Array.isArray(result.headers) && result.headers.length === chunk.length,
                "trusted header count mismatch"
            );
            const decoded = result.headers.map((entry: unknown, index: number) => {
                check(entry && typeof entry === "object", "invalid trusted header entry");
                const value = entry as Record<string, unknown>;
                const block = header(value.header, value.headerHash);
                check(block.number === chunk[index], "trusted header number mismatch");
                return block;
            });
            check(
                decoded[decoded.length - 1]!.hash === word(range.blockHash),
                "trusted header range anchor mismatch"
            );
            for (const block of decoded) {
                const previous = blocks[blocks.length - 1];
                check(
                    !previous || block.parentHash === previous.hash,
                    "trusted header parent mismatch"
                );
                blocks.push(block);
            }
        }
        return blocks;
    }
    async getCanonicalBlocks(numbers: readonly bigint[]): Promise<CanonicalBlock[]> {
        for (const number of numbers)
            check(
                typeof number === "bigint" && number >= 0n && number < 1n << 63n,
                "invalid block number"
            );
        const blocks: CanonicalBlock[] = [];
        for (let offset = 0; offset < numbers.length; offset += 256) {
            const chunk = numbers.slice(offset, offset + 256);
            const results = await this.#readBatch(
                chunk.map((number) => ({ kind: "header", block: blockTag(number) }))
            ).catch((error: unknown) => {
                if (
                    error instanceof ProtocolRpcError &&
                    ((error.kind === "rpc" && [-32601, -32602, -32004].includes(error.code!)) ||
                        (error.kind === "http" && [400, 405, 413, 501].includes(error.code!)))
                )
                    return undefined;
                throw error;
            });
            if (!results) {
                const live: CanonicalBlock[] = [];
                for (let start = 0; start < numbers.length; start += 8)
                    live.push(
                        ...(await Promise.all(
                            numbers.slice(start, start + 8).map((number) => this.getBlock(number))
                        ))
                    );
                return live;
            }
            for (let index = 0; index < results.length; index++) {
                const r = results[index]!;
                const block = header(r.header, r.headerHash);
                check(block.number === chunk[index], "trusted header number mismatch");
                blocks.push(block);
            }
        }
        return blocks;
    }
    /** @internal Live compact discovery reads only. Do not cache for submission. */
    async getDiscoveryHeaders(
        scope: DeploymentContext,
        numbers: readonly bigint[],
        binding?: import("../bindings/client/Protocol").Protocol
    ) {
        this.context(scope);
        check(numbers.length > 0 && numbers.length <= 17, "invalid discovery header count");
        const heights = [...numbers];
        const { protocol, registry, chainId } = this.#client.trustedDeployment(scope);
        const highest = heights.reduce((a, b) => (a > b ? a : b));
        const block = blockTag(highest);
        const target = { address: protocol.address, block };
        const rows = await this.#readBatch([
            { kind: "header", block: "finalized" },
            ...heights.map((n) => ({ kind: "header", block: blockTag(n) })),
            ...(binding
                ? [
                      { kind: "code", ...target },
                      { kind: "call", ...target, data: abi.encodeFunctionData("VERSION") },
                      ...(registry
                          ? [
                                {
                                    kind: "call",
                                    ...target,
                                    data: abi.encodeFunctionData("addressRegistry"),
                                },
                                { kind: "code", block, address: registry.address },
                            ]
                          : []),
                  ]
                : []),
        ]);
        if (binding) {
            // Use the same version, runtime and registry checks as the ordinary
            // deployment path. These reads are scoped to this discovery only.
            check(highest >= protocol.fromBlock, "compact before deployment");
            const facts = rows.splice(heights.length + 1);
            await binding.validateDeployment({
                getChainId: async () => chainId,
                getCode: async (address: Address) => {
                    if (address === protocol.address) return bytes(facts[0]!.data);
                    check(registry && address === registry.address, "compact registry mismatch");
                    return bytes(facts[3]!.data);
                },
                getProtocolVersion: async () => BigInt(word(facts[1]!.data)),
                getProtocolAddressRegistry: async () =>
                    getAddress(
                        abi.decodeFunctionResult("addressRegistry", word(facts[2]!.data))[0]
                    ) as Address,
            });
        }
        const first = rows.shift()!;
        const finalized = first.header == null ? null : header(first.header, first.headerHash);
        const blocks = rows.map((r, index) => {
            const block = header(r.header, r.headerHash);
            check(block.number === heights[index], "trusted header number mismatch");
            return block;
        });
        return { blocks, finalized };
    }

    /** Pin the runtime and selected facts to a single ephemeral fee estimate. */
    async previewNoteFacts(
        scope: DeploymentContext,
        roots: readonly { treeId: bigint; root: Hex }[],
        nullifiers: readonly Hex[],
        at?: CanonicalBlock
    ) {
        this.context(scope);
        const protocol = this.#client.trustedDeployment(scope).protocol;
        const rootCalls = roots.map(({ treeId, root }) => {
            check(treeId > 0n && treeId <= BigInt(Number.MAX_SAFE_INTEGER), "invalid preview tree");
            return abi.encodeFunctionData("rootHistory", [treeId, word(root)]);
        });
        const calls = [
            ...rootCalls,
            ...nullifiers.map((n) => abi.encodeFunctionData("isNullifierSpent", [word(n)])),
        ];
        const anchor = at && { ...at };
        const block = anchor
            ? await this.getBlock(anchor.number)
            : await this.getTrustedLatestBlock();
        check(!anchor || sameCanonicalBlock(block, anchor), "preview anchor mismatch");
        check(block.number >= protocol.fromBlock, "preview before deployment");
        const target = { address: protocol.address, block: blockTag(block.number) };
        const rows = await this.readChunks([
            { kind: "code", ...target },
            ...calls.map((data) => ({ kind: "call", ...target, data })),
        ]);
        check(
            keccak256(bytes(rows.shift()!.data)) === protocol.runtimeCodeHash,
            "preview runtime mismatch"
        );
        const values = rows.map((r) => booleanWord(r.data));
        check(
            sameCanonicalBlock(block, await this.getBlock(block.number)),
            "preview anchor changed"
        );
        return {
            block,
            known: values.slice(0, rootCalls.length),
            spent: values.slice(rootCalls.length),
        };
    }

    private async readChunks(requests: readonly unknown[]) {
        const rows: Record<string, unknown>[] = [];
        for (let i = 0; i < requests.length; i += 240)
            rows.push(...(await this.#readBatch(requests.slice(i, i + 240))));
        return rows;
    }

    /** @internal Group only the nullifiers used in a trusted compact inventory audit. */
    async getCompactSpent(
        scope: DeploymentContext,
        nullifiers: readonly Hex[],
        block: CanonicalBlock
    ) {
        this.context(scope);
        if (!nullifiers.length) return [];
        const anchor = { ...block };
        const calls = nullifiers.map((n) => ({
            kind: "call",
            address: this.#scope.protocolAddress,
            block: blockTag(anchor.number),
            data: abi.encodeFunctionData("isNullifierSpent", [word(n)]),
        }));
        check(
            sameCanonicalBlock(anchor, await this.getBlock(anchor.number)),
            "trusted spent block mismatch"
        );
        const rows = await this.readChunks(calls);
        const spent = rows.map((r) => booleanWord(r.data));
        check(
            sameCanonicalBlock(anchor, await this.getBlock(anchor.number)),
            "trusted spent block changed"
        );
        return spent;
    }

    async getTrustedLatestBlock() {
        const block = await this.getBlockByTag("latest");
        check(block, "trusted header not found");
        return block;
    }
    async getLatestBlockNumber() {
        return (await this.getTrustedLatestBlock()).number;
    }
    async getChainId() {
        await this.getLatestBlockNumber();
        return this.#scope.chainId;
    }
    async getCode(address: Address, block?: CanonicalBlock): Promise<Hex> {
        if (block)
            check(
                (await this.getBlock(block.number)).hash === block.hash,
                "trusted code block mismatch"
            );
        return bytes(
            (
                await this.#read({
                    kind: "code",
                    block: blockTag(block?.number ?? "latest"),
                    address: getAddress(address),
                })
            ).data
        );
    }
    async callContract(
        request: { to: Address; from?: Address; data: Hex; gas?: number },
        number: bigint | FinalityTag = "latest"
    ): Promise<Hex> {
        check(
            Object.keys(request).every((k) => ["to", "from", "data", "gas"].includes(k)),
            "unsupported trusted call fields"
        );
        if (request.gas !== undefined)
            check(
                Number.isSafeInteger(request.gas) && request.gas >= 0 && request.gas <= 30000000,
                "invalid trusted gas"
            );
        return bytes(
            (
                await this.#read({
                    kind: "call",
                    block: blockTag(number),
                    address: getAddress(request.to),
                    ...(request.from ? { from: getAddress(request.from) } : {}),
                    data: bytes(request.data),
                    ...(request.gas === undefined ? {} : { gas: request.gas }),
                })
            ).data
        );
    }
    private async contract(
        scope: DeploymentContext,
        address: Address,
        iface: Interface,
        name: string,
        args: readonly unknown[],
        block?: CanonicalBlock
    ) {
        this.context(scope);
        if (block)
            check(
                (await this.getBlock(block.number)).hash === block.hash,
                "trusted call block mismatch"
            );
        const data = await this.callContract(
            { to: address, data: iface.encodeFunctionData(name, args) as Hex },
            block?.number ?? "latest"
        );
        return iface.decodeFunctionResult(name, data);
    }
    async getProtocolAddressRegistry(address: Address, block?: CanonicalBlock): Promise<Address> {
        return getAddress(
            (await this.contract(this.#scope, address, abi, "addressRegistry", [], block))[0]
        ) as Address;
    }
    async getProtocolVersion(address: Address, block?: CanonicalBlock): Promise<bigint> {
        return BigInt((await this.contract(this.#scope, address, abi, "VERSION", [], block))[0]);
    }
    async getFundingNonce(scope: DeploymentContext, payer: Address, block: CanonicalBlock) {
        return BigInt(
            (await this.contract(scope, scope.protocolAddress, abi, "nonces", [payer], block))[0]
        );
    }
    async isKnownRoot(scope: DeploymentContext, treeId: bigint, root: Hex, block: CanonicalBlock) {
        return (
            await this.contract(
                scope,
                scope.protocolAddress,
                abi,
                "rootHistory",
                [treeId, root],
                block
            )
        )[0] as boolean;
    }
    async isSpent(scope: DeploymentContext, nullifiers: readonly Hex[], block: CanonicalBlock) {
        const copied = nullifiers.map(word);
        const result: boolean[] = [];
        for (let offset = 0; offset < copied.length; offset += 4) {
            result.push(
                ...(await Promise.all(
                    copied
                        .slice(offset, offset + 4)
                        .map(
                            async (n) =>
                                (
                                    await this.contract(
                                        scope,
                                        scope.protocolAddress,
                                        abi,
                                        "isNullifierSpent",
                                        [n],
                                        block
                                    )
                                )[0] as boolean
                        )
                ))
            );
        }
        return result;
    }

    async getTokenBalanceAllowance(
        scope: DeploymentContext,
        owner: Address,
        token: Address,
        block: CanonicalBlock
    ) {
        const tokenAbi = new Interface([
            "function balanceOf(address) view returns(uint256)",
            "function allowance(address,address) view returns(uint256)",
        ]);
        const [balance, allowance] = await Promise.all([
            this.contract(scope, token, tokenAbi, "balanceOf", [owner], block),
            this.contract(
                scope,
                token,
                tokenAbi,
                "allowance",
                [owner, scope.protocolAddress],
                block
            ),
        ]);
        return { balance: BigInt(balance[0]), allowance: BigInt(allowance[0]) };
    }
    async getTransaction(hash: Hex) {
        const r = await this.#read({ kind: "transaction", transactionHash: word(hash) });
        if (r.transaction == null) return null;
        const { decodeTrustedTransaction } = await import("./trusted-transaction");
        return decodeTrustedTransaction(r.transaction, hash);
    }
    /** Resolve the transaction-wide charge only on demand, bound to the scanned block. */
    async getTransactionGas(hash: Hex, block: Pick<CanonicalBlock, "number" | "hash">) {
        const id = word(hash);
        const { number, hash: blockHash } = block;
        const [tx, result] = await this.#readBatch([
            { kind: "transaction", transactionHash: id },
            { kind: "receipt", transactionHash: id },
        ]);
        check(
            tx && tx.pending === false && tx.transaction && result?.receipt,
            "missing mined gas facts"
        );
        const { verifiedSignedTransaction } = await import("./trusted-transaction");
        const signed = verifiedSignedTransaction(tx.transaction, id);
        const receipt = result.receipt as Record<string, unknown>;
        const used = quantity(receipt.gasUsed);
        const price = quantity(receipt.effectiveGasPrice);
        const max = signed.maxFeePerGas ?? signed.gasPrice;
        check(
            signed.chainId === this.#scope.chainId &&
                getAddress(tx.transactionFrom as string) === signed.from &&
                word(receipt.transactionHash) === id &&
                word(receipt.blockHash) === word(blockHash) &&
                quantity(receipt.blockNumber) === number &&
                quantity(receipt.status) === 1n &&
                used > 0n &&
                used <= signed.gasLimit &&
                max !== null &&
                price <= max &&
                used * price < 1n << 256n,
            "inconsistent transaction gas"
        );
        return { payer: signed.from as Address, cost: used * price };
    }
    async getReceipt(hash: Hex): Promise<CanonicalReceipt | null> {
        const r = await this.#read({ kind: "receipt", transactionHash: word(hash) });
        if (r.receipt == null) return null;
        const receipt = r.receipt as Record<string, unknown>;
        check(word(receipt.transactionHash) === word(hash), "trusted receipt transaction mismatch");
        const status = quantity(receipt.status);
        check(status === 0n || status === 1n, "invalid trusted receipt status");
        const block = await this.getBlock(quantity(receipt.blockNumber));
        check(block.hash === word(receipt.blockHash), "trusted receipt block mismatch");
        check(Array.isArray(receipt.logs), "invalid trusted receipt logs");
        const logs = receipt.logs.map((raw: Record<string, unknown>) => {
            check(
                !raw.removed &&
                    word(raw.transactionHash) === word(hash) &&
                    word(raw.blockHash) === block.hash &&
                    quantity(raw.blockNumber) === block.number &&
                    Array.isArray(raw.topics),
                "invalid trusted receipt log"
            );
            const index = quantity(raw.logIndex);
            check(index <= BigInt(Number.MAX_SAFE_INTEGER), "invalid trusted log index");
            return {
                address: getAddress(raw.address as string) as Address,
                data: bytes(raw.data),
                topics: raw.topics.map(word),
                transactionHash: word(hash),
                logIndex: Number(index),
            };
        });
        return {
            block,
            transactionHash: word(hash),
            status: status === 1n ? "success" : "reverted",
            logs,
        };
    }
}
