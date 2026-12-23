import { EventFragment, type ParamType } from "ethers/abi";
import {
    invisiCoreAbi,
    invisiAddressRegistryAbi,
    broadcasterRegistryAbi,
    type Address,
    type Hex,
} from "@invisi-labs/protocol/contracts";
import type { ProtocolDeployment } from "../deployment/deployment";
import { invalid, ProtocolRpcError } from "../transport/errors";
import { hash, integer, numeric, object } from "../validation/values";

export const MAX_EVENT_BLOCKS = 1_000_000;
const MAX_CURSOR_RESTARTS = 2;
const MAX_BUFFERED_HEIGHT_BYTES = 64 * 1024 * 1024;
// Measure split fragments in their original wire form without exposing extra
// response fields or retaining the original JSON after decoding.
const fragmentBytes = new WeakMap<EventFragmentBlock, number>();

export interface EventsRange {
    fromBlock: bigint;
    toBlock: bigint;
    direction: "forward" | "backward";
    blockHash?: Hex;
}
export interface EventsRequest extends EventsRange {
    cursor?: string;
}
export interface EventChange {
    logIndex: number;
    emitter: Address;
    name: string;
    /** ABI tuples retain their names. All ABI uint values are bigint. */
    args: Record<string, unknown>;
}
export interface EventTransaction {
    txIndex: number;
    txHash: Hex;
    changes: EventChange[];
}
export interface EventBlock {
    height: bigint;
    hash: Hex;
    parentHash: Hex;
    timestamp: bigint;
    transactions: EventTransaction[];
}
export interface EventFragmentBlock extends EventBlock {
    part: number;
    parts: number;
}
export interface EventCoverage {
    from: bigint;
    through: bigint;
    endHash: Hex;
}
export interface EventsPage {
    compactVersion: 1;
    chainId: bigint;
    protocolAddress: Address;
    direction: EventsRange["direction"];
    covered: EventCoverage | null;
    blocks: EventFragmentBlock[];
    nextCursor: string | null;
}
/** One continuous interval with only complete heights, including intervening empty heights. */
export interface EventsInterval {
    covered: EventCoverage;
    blocks: EventBlock[];
}

function check(value: unknown, message: string): asserts value {
    if (!value) invalid("Invalid compact " + message);
}
function nonzero(value: unknown) {
    const result = hash(value);
    check(BigInt(result) !== 0n, "zero hash");
    return result;
}
function number(value: unknown): number {
    check(typeof value === "number" && Number.isSafeInteger(value) && value >= 0, "integer");
    return value;
}
function address(value: unknown): Address {
    check(typeof value === "string" && /^0x[0-9a-fA-F]{40}$/.test(value), "address");
    return value.toLowerCase() as Address;
}
function array(value: unknown): unknown[] {
    check(Array.isArray(value), "array");
    return value;
}
function record(value: unknown, keys: readonly string[]) {
    const input = object(value);
    check(
        Object.keys(input).length === keys.length && keys.every((key) => Object.hasOwn(input, key)),
        "object fields"
    );
    return input;
}
function cursor(value: unknown): string {
    check(typeof value === "string" && value.length > 0 && value.length <= 4096, "cursor");
    return value;
}

export function eventParams(deployment: ProtocolDeployment, request: EventsRequest) {
    const { fromBlock, toBlock, direction } = object(request);
    check(
        Object.keys(request).every((key) =>
            ["fromBlock", "toBlock", "direction", "blockHash", "cursor"].includes(key)
        ),
        "request fields"
    );
    check(direction === "forward" || direction === "backward", "direction");
    check(
        typeof fromBlock === "bigint" &&
            typeof toBlock === "bigint" &&
            fromBlock >= 0n &&
            toBlock >= fromBlock &&
            toBlock - fromBlock < BigInt(MAX_EVENT_BLOCKS) &&
            [deployment.protocol, deployment.registry, deployment.broadcasterRegistry].some(
                (contract) => contract && contract.fromBlock <= fromBlock
            ),
        "range"
    );
    return {
        fromBlock: numeric(fromBlock),
        toBlock: numeric(toBlock),
        direction,
        ...(Object.hasOwn(request, "blockHash") ? { blockHash: nonzero(request.blockHash) } : {}),
        ...(Object.hasOwn(request, "cursor") ? { cursor: cursor(request.cursor) } : {}),
    };
}

// Use the deployment ABIs, including registry events whose indexed projections differ
// from the original argument names. Never coerce a numeric JSON value to an ABI uint.
const definitions = new Map<object, Map<string, EventFragment>>();
function fields(inputs: readonly ParamType[], value: unknown): Record<string, unknown> {
    const args = object(value);
    check(Object.keys(args).length === inputs.length, "argument count");
    return Object.fromEntries(
        inputs.map((input) => {
            check(Object.hasOwn(args, input.name), "argument name");
            return [input.name, argument(input, args[input.name])];
        })
    );
}
function argument(input: ParamType, value: unknown): unknown {
    if (input.isArray()) {
        const items = array(value);
        check(input.arrayLength < 0 || items.length === input.arrayLength, "array length");
        return items.map((item) => argument(input.arrayChildren, item));
    }
    if (input.isTuple()) return fields(input.components, value);
    const type = input.type;
    if (type.startsWith("uint")) {
        check(typeof value === "string" && value.length <= 78, "uint");
        return integer(value, Number(type.slice(4)));
    }
    if (type === "address") return address(value);
    if (type.startsWith("bytes")) {
        check(
            typeof value === "string" &&
                /^0x(?:[0-9a-fA-F]{2})*$/.test(value) &&
                (type === "bytes" || value.length === 2 + 2 * Number(type.slice(5))),
            "bytes"
        );
        return value.toLowerCase();
    }
    check(
        (type === "bool" && typeof value === "boolean") ||
            (type === "string" && typeof value === "string"),
        "ABI type"
    );
    return value;
}

function parseChange(deployment: ProtocolDeployment, height: bigint, value: unknown): EventChange {
    const change = record(value, ["logIndex", "emitter", "name", "args"]),
        emitter = address(change.emitter);
    const logIndex = number(change.logIndex);
    check(logIndex <= 0xffff_ffff, "log index");
    const sources = [
        [deployment.protocol, invisiCoreAbi],
        [deployment.registry, invisiAddressRegistryAbi],
        [deployment.broadcasterRegistry, broadcasterRegistryAbi],
    ] as const;
    const source = sources.find(
        ([contract]) =>
            contract && contract.address.toLowerCase() === emitter && height >= contract.fromBlock
    );
    check(source, "event emitter");
    const abi = source[1];
    let events = definitions.get(abi);
    if (!events) {
        events = new Map();
        for (const entry of abi)
            if (entry.type === "event") events.set(entry.name, EventFragment.from(entry));
        definitions.set(abi, events);
    }
    const name = change.name;
    check(typeof name === "string" && events.has(name), "event name");
    return {
        logIndex,
        emitter,
        name,
        args: fields(events.get(name)!.inputs, change.args),
    };
}

function follows(previous: EventFragmentBlock, current: EventFragmentBlock, forward: boolean) {
    if (previous.height === current.height) {
        check(
            previous.hash === current.hash &&
                previous.parentHash === current.parentHash &&
                previous.timestamp === current.timestamp &&
                previous.parts === current.parts &&
                current.part === previous.part + 1,
            "fragment continuity"
        );
        const last = previous.transactions.at(-1)!,
            first = current.transactions[0]!;
        check(
            first.txIndex > last.txIndex &&
                first.changes[0]!.logIndex > last.changes.at(-1)!.logIndex,
            "fragment order"
        );
    } else {
        const [low, high] = forward ? [previous, current] : [current, previous];
        check(
            low.height < high.height && previous.part + 1 === previous.parts && current.part === 0,
            "height order"
        );
        check(low.hash !== high.hash, "repeated block hash");
        if (low.height + 1n === high.height) check(low.hash === high.parentHash, "parent hash");
    }
}

export function parseEvents(
    deployment: ProtocolDeployment,
    query: EventsRequest,
    value: unknown
): EventsPage {
    const page = record(value, [
        "compactVersion",
        "chainId",
        "protocolAddress",
        "direction",
        "covered",
        "blocks",
        "nextCursor",
    ]);
    check(
        page.compactVersion === 1 &&
            page.chainId === String(deployment.chainId) &&
            address(page.protocolAddress) === deployment.protocol.address.toLowerCase() &&
            page.direction === query.direction,
        "deployment, version or direction"
    );
    const nextCursor = page.nextCursor === null ? null : cursor(page.nextCursor);
    check(nextCursor !== query.cursor, "repeated cursor");
    const raw = array(page.blocks);
    check(
        raw.length <= 2048 &&
            new TextEncoder().encode(JSON.stringify(page)).length <= 8 * 1024 * 1024,
        "page size"
    );
    const forward = query.direction === "forward";
    const coverage =
        page.covered === null ? null : record(page.covered, ["from", "through", "endHash"]);
    const covered = coverage && {
        from: BigInt(number(coverage.from)),
        through: BigInt(number(coverage.through)),
        endHash: nonzero(coverage.endHash),
    };
    if (covered) {
        const { from, through, endHash } = covered;
        check(query.fromBlock <= from && from <= through && through <= query.toBlock, "coverage");
        if (!query.cursor && forward) check(from === query.fromBlock, "coverage start");
        if (query.blockHash && through === query.toBlock)
            check(endHash === query.blockHash.toLowerCase(), "anchor");
        if (!query.cursor && !forward && query.blockHash)
            check(through === query.toBlock, "exact endpoint");
        if (nextCursor)
            check(forward ? through < query.toBlock : from > query.fromBlock, "cursor past range");
        else if (!forward) check(from === query.fromBlock, "incomplete backward range");
        else if (query.blockHash) check(through === query.toBlock, "incomplete exact range");
    } else if (!nextCursor) {
        check(!query.blockHash && !query.cursor && !raw.length, "empty endpoint");
    } else check(raw.length > 0, "nonadvancing cursor");

    const blocks: EventFragmentBlock[] = [],
        hashes = new Set<Hex>();
    let count = 0;
    for (const item of raw) {
        const b = record(item, [
                "height",
                "hash",
                "parentHash",
                "timestamp",
                "part",
                "parts",
                "transactions",
            ]),
            height = BigInt(number(b.height));
        const block: EventFragmentBlock = {
            height,
            hash: nonzero(b.hash),
            parentHash: hash(b.parentHash),
            timestamp: BigInt(number(b.timestamp)),
            part: number(b.part),
            parts: number(b.parts),
            transactions: [],
        };
        check(
            query.fromBlock <= height && height <= query.toBlock && block.part < block.parts,
            "fragment bounds"
        );
        if (height === query.toBlock && query.blockHash)
            check(block.hash === query.blockHash.toLowerCase(), "endpoint hash");
        check(block.hash !== block.parentHash, "self-parent hash");
        if (covered) {
            check(
                (height === covered.through) === (block.hash === covered.endHash),
                "coverage hash"
            );
            if (height === covered.through + 1n)
                check(block.parentHash === covered.endHash, "partial parent hash");
        }
        let txIndex = -1,
            logIndex = -1;
        for (const entry of array(b.transactions)) {
            const tx = record(entry, ["txIndex", "txHash", "changes"]),
                index = number(tx.txIndex),
                txHash = nonzero(tx.txHash);
            check(index > txIndex && !hashes.has(txHash), "transaction order");
            hashes.add(txHash);
            txIndex = index;
            const changes = array(tx.changes).map((item) => {
                check(++count <= 9999, "change limit");
                const change = parseChange(deployment, height, item);
                check(change.logIndex > logIndex, "log order");
                logIndex = change.logIndex;
                return change;
            });
            check(changes.length > 0, "empty transaction");
            block.transactions.push({ txIndex, txHash, changes });
        }
        check(block.transactions.length > 0, "empty fragment");
        if (blocks.length) follows(blocks.at(-1)!, block, forward);
        else if (!query.cursor) check(block.part === 0, "first fragment");
        if (block.parts > 1)
            fragmentBytes.set(block, new TextEncoder().encode(JSON.stringify(item)).byteLength);
        blocks.push(block);
    }
    const last = blocks.at(-1);
    const incomplete = last && last.part + 1 < last.parts ? last.height : undefined;
    if (incomplete !== undefined) {
        check(nextCursor, "truncated height");
        if (covered)
            check(
                incomplete === (forward ? covered.through + 1n : covered.from - 1n),
                "partial height"
            );
        else if (!query.cursor && (forward || query.blockHash))
            check(incomplete === (forward ? query.fromBlock : query.toBlock), "partial endpoint");
    } else if (!covered) check(!nextCursor, "missing coverage");
    for (const { height } of blocks)
        check(
            height === incomplete ||
                (covered && height >= covered.from && height <= covered.through),
            "uncovered height"
        );
    return {
        compactVersion: 1,
        chainId: deployment.chainId,
        protocolAddress: deployment.protocol.address,
        direction: query.direction,
        covered,
        blocks,
        nextCursor,
    };
}

export async function* completeEvents(
    range: EventsRange,
    getPage: (query: EventsRequest) => Promise<EventsPage>,
    maxBufferedBytes = MAX_BUFFERED_HEIGHT_BYTES
): AsyncGenerator<EventsInterval> {
    check(!Object.hasOwn(range, "cursor"), "initial cursor");
    const forward = range.direction === "forward",
        seen = new Set<string>(),
        hashes = new Set<Hex>();
    let edge: bigint | undefined = forward
        ? range.fromBlock
        : range.blockHash
          ? range.toBlock
          : undefined;
    let previous: EventFragmentBlock | undefined, partial: EventBlock | undefined;
    let bufferedBytes = 0;
    // The previous complete interval may end in empty heights. Its boundary
    // hash still constrains the adjacent event or the next covered interval.
    let boundaryHash: Hex | undefined;
    let query: EventsRequest = { ...range };
    let anchor: EventCoverage | undefined;
    let replayHash: Hex | undefined;
    let restarts = 0;
    while (true) {
        let page: EventsPage;
        try {
            page = await getPage(query);
        } catch (error) {
            if (
                !query.cursor ||
                restarts >= MAX_CURSOR_RESTARTS ||
                !(error instanceof ProtocolRpcError) ||
                error.kind !== "rpc" ||
                error.code !== -32102 ||
                (error.reason !== undefined && error.reason !== "CURSOR_INVALID") ||
                edge === undefined
            )
                throw error;
            restarts++;
            // -32102 can also indicate a hash mismatch. Recheck the highest
            // delivered endpoint before starting a fresh scan of the gap.
            if (anchor) {
                await getPage({
                    fromBlock: anchor.through,
                    toBlock: anchor.through,
                    direction: range.direction,
                    blockHash: anchor.endHash,
                });
            }
            query = forward
                ? { ...range, fromBlock: edge }
                : {
                      fromBlock: range.fromBlock,
                      toBlock: edge,
                      direction: range.direction,
                      ...(partial ? { blockHash: partial.hash } : {}),
                  };
            // Forget only uncommitted fragments. Already delivered transaction
            // hashes and boundary continuity still apply to the new request.
            if (partial) {
                replayHash = partial.hash;
                for (const tx of partial.transactions) hashes.delete(tx.txHash);
                partial = undefined;
                previous = undefined;
                bufferedBytes = 0;
            }
            seen.clear();
            continue;
        }
        const { covered, blocks, nextCursor } = page;
        if (replayHash) {
            check(
                blocks[0]?.height === edge && blocks[0]?.hash === replayHash,
                "unfinished block changed"
            );
            replayHash = undefined;
        }
        if (nextCursor) {
            check(!seen.has(nextCursor), "cursor cycle");
            seen.add(nextCursor);
        }
        const start = covered ? (forward ? covered.from : covered.through) : blocks[0]?.height;
        if (start === undefined) {
            check(!restarts, "recovery before pending range");
            return;
        }
        check(edge === undefined || edge === start, "coverage continuity");
        if (boundaryHash && forward && blocks[0] && blocks[0].height === edge)
            check(blocks[0].parentHash === boundaryHash, "forward coverage parent hash");
        if (boundaryHash && !forward && covered)
            check(covered.endHash === boundaryHash, "backward coverage parent hash");
        if (partial) check(blocks[0]?.height === partial.height, "missing fragment");
        else if (blocks[0]) check(blocks[0].part === 0, "missing initial fragment");
        const completed: EventBlock[] = [];
        for (const block of blocks) {
            if (previous) follows(previous, block, forward);
            if (block.parts > 1) {
                const bytes = fragmentBytes.get(block);
                check(bytes !== undefined, "fragment size");
                bufferedBytes += bytes;
                check(bufferedBytes <= maxBufferedBytes, "height exceeds fragment buffer limit");
            }
            for (const tx of block.transactions) {
                check(!hashes.has(tx.txHash), "duplicate transaction");
                hashes.add(tx.txHash);
            }
            const { height, hash, parentHash, timestamp } = block;
            partial ??= { height, hash, parentHash, timestamp, transactions: [] };
            partial.transactions.push(...block.transactions);
            previous = block;
            if (block.part + 1 === block.parts) {
                completed.push(partial);
                partial = undefined;
                bufferedBytes = 0;
            }
        }
        if (covered) {
            if (forward || !anchor) anchor = { ...covered };
            edge = forward ? covered.through + 1n : covered.from - 1n;
            const low = completed.at(-1);
            boundaryHash = forward
                ? covered.endHash
                : low?.height === covered.from
                  ? low.parentHash
                  : undefined;
            yield { covered, blocks: completed };
        } else edge = start;
        if (!nextCursor) return;
        query = { ...query, cursor: nextCursor };
    }
}
