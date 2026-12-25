import {
    sameCanonicalBlock,
    type CanonicalBlock,
    type ChainReader,
    type ProtocolDataProvider,
} from "@invisi-labs/protocol";
import {
    MAX_EVENT_BLOCKS,
    type EventsRange,
    type ProtocolRpcClient,
    type Protocol,
} from "@invisi-labs/rpc";
import type { TrustedProvider } from "@invisi-labs/rpc/trusted-provider";
import {
    preparationDeployment,
    extractDeliveryCandidates,
    type DeliveryEventLog,
} from "@invisi-labs/sdk/session-support";
import type { WalletState, WalletScope, WalletStore } from "../storage/state";
import type { PublicHistory } from "./history";
import { headerHashes } from "./checkpoints";
import type { PublicHistoryPage } from "./store";

export type HistorySource = "receipts" | "compact";

export function historySource(
    reader: ChainReader,
    provider: ProtocolDataProvider,
    source?: HistorySource
): HistorySource {
    const supported = "scanEvents" in provider && typeof provider.scanEvents === "function";
    if (source === "compact" && !supported)
        throw Error("Compact history requires invisi_getEvents");
    if (source !== undefined) {
        if (source !== "receipts" && source !== "compact") throw Error("Invalid history source");
        return source;
    }
    return supported &&
        "trustsCompactEvents" in reader &&
        typeof reader.trustsCompactEvents === "function" &&
        reader.trustsCompactEvents(provider)
        ? "compact"
        : "receipts";
}

/** Only a same-publisher reader pinned to this exact deployment may group private queries. */
export function compactPublisher({
    reader,
    protocolRpc,
    protocol,
}: Pick<PublicHistory["options"], "protocol" | "reader" | "protocolRpc">) {
    const trusted = reader as TrustedProvider;
    const rpc = protocolRpc as ProtocolRpcClient;
    if (
        typeof trusted.trustsCompactEvents !== "function" ||
        !trusted.trustsCompactEvents(rpc) ||
        typeof rpc.trustedDeployment !== "function" ||
        typeof trusted.getDiscoveryHeaders !== "function"
    )
        return;
    if (
        preparationDeployment(rpc.trustedDeployment(protocol.context)) !==
        preparationDeployment(protocol.deployment)
    )
        throw Error("compact publisher deployment mismatch");
    return { reader: trusted, rpc };
}

/** No overlap with an indexed interval. Transport errors are separate. */
export class CompactHistoryPendingError extends Error {
    constructor() {
        super("Compact history pending indexing");
    }
}

export const compactSpan = BigInt(MAX_EVENT_BLOCKS);

// A wallet may plan one scan across several public requests. Preserve the
// authenticated planning bound even if the index advances before the first page.
// Internal hint for live account backfills spanning disjoint private holes.
export const compactBackfill = Symbol("compact account backfill");
export const compactObservation = Symbol("compact history observation");
export type CompactHeads = Awaited<ReturnType<typeof compactHeads>>;

/** Limit automatic discovery to heights available from both data sources.
 * Track a native finalized checkpoint independently from indexed event coverage.
 */
export async function compactHeads(
    {
        reader,
        protocol,
        protocolRpc,
    }: { reader: ChainReader; protocol: Protocol; protocolRpc: ProtocolDataProvider },
    signal?: AbortSignal,
    { pinnedEnd, account }: { pinnedEnd?: bigint; account?: WalletState } = {}
) {
    signal?.throwIfAborted();
    const maximum =
        typeof reader.getLatestBlockNumber === "function"
            ? await reader.getLatestBlockNumber()
            : pinnedEnd;
    if (maximum !== undefined && (typeof maximum !== "bigint" || maximum < 0n))
        throw Error("Invalid compact chain head");
    const trusted = compactPublisher({ reader, protocolRpc, protocol });
    const status = trusted
        ? await trusted.rpc.getCompactHistoryClaims(protocol.context, signal ? { signal } : {})
        : "getCompactHistoryStatus" in protocolRpc &&
            typeof protocolRpc.getCompactHistoryStatus === "function"
          ? await (protocolRpc as ProtocolRpcClient).getCompactHistoryStatus(
                protocol.context,
                maximum,
                signal ? { signal } : {}
            )
          : await protocolRpc.getStatus(protocol.context, signal ? { signal } : {});
    const claimed = status.indexedHead;
    if (!claimed) throw new CompactHistoryPendingError();
    const height = maximum !== undefined && maximum < claimed.number ? maximum : claimed.number;
    const finalized = status.finality?.finalized;
    const heights = [
        ...new Set([
            height,
            ...(maximum !== undefined && maximum > height ? [maximum] : []),
            ...(finalized?.status === "available" &&
            finalized.block &&
            (maximum === undefined || finalized.block.number <= maximum)
                ? [finalized.block.number]
                : []),
        ]),
    ];
    const discovery = await trusted?.reader.getDiscoveryHeaders(
        protocol.context,
        heights,
        protocol
    );
    signal?.throwIfAborted();
    const live = (n: bigint) =>
        discovery ? discovery.blocks[heights.indexOf(n)]! : reader.getBlock(n);
    const indexedHead = await live(height);
    if (
        indexedHead.number !== height ||
        (height === claimed.number && !sameCanonicalBlock(indexedHead, claimed))
    )
        throw Error("Protocol RPC indexed head is not canonical");
    const knownHead = maximum !== undefined && maximum > height ? await live(maximum) : indexedHead;
    if (maximum !== undefined && knownHead.number !== maximum)
        throw Error("Wrong compact chain head");
    // Authenticate only the finalized claim from this same status response.
    // A publisher-pinned reader shares the issuer; independent readers must
    // also authorize the height with their own native tag.
    let verifiedFinalized: CanonicalBlock | undefined;
    if (
        finalized?.status === "available" &&
        finalized.block &&
        (maximum === undefined || finalized.block.number <= maximum)
    ) {
        const candidate = finalized.block;
        const primary = discovery
            ? discovery.finalized
            : "trustsCompactEvents" in reader &&
                typeof reader.trustsCompactEvents === "function" &&
                reader.trustsCompactEvents(protocolRpc)
              ? candidate
              : await reader.getBlockByTag?.("finalized").catch(() => null);
        signal?.throwIfAborted();
        if (primary && primary.number >= candidate.number) {
            const canonical =
                candidate.number === height ? indexedHead : await live(candidate.number);
            if (
                !sameCanonicalBlock(canonical, candidate) ||
                (primary.number === candidate.number && !sameCanonicalBlock(canonical, primary))
            )
                throw Error("Compact finalized header mismatch");
            verifiedFinalized = candidate.number < height ? canonical : indexedHead;
        }
    }
    // A private checkpoint can survive eviction or replacement of the public
    // cache. Its hash must be checked again before it can identify the tip.
    const checkpoint =
        account?.compactHistory && !account.invalidated
            ? (account.discoveryRanges?.at(-1)?.block ?? account.discoveryThrough)
            : undefined;
    return {
        indexedHead,
        knownHead,
        verifiedFinalized,
        checkpoint,
        generation: account?.publicHistoryGeneration,
    };
}

export function compactTarget(lower: bigint, requested: bigint, head: bigint) {
    if (lower > head) throw new CompactHistoryPendingError();
    return requested < head ? requested : head;
}

/** Verify sparse event headers against the selected chain reader. Never expand empty spans. */
async function verifyHeaders(
    reader: ChainReader,
    expected: CanonicalBlock[],
    signal?: AbortSignal
) {
    const width = reader.getCanonicalBlocks ? 20 : 8;
    for (let start = 0; start < expected.length; start += width) {
        signal?.throwIfAborted();
        const group = expected.slice(start, start + width);
        const heights = group.map((b) => b.number);
        const live = reader.getCanonicalBlocks
            ? await reader.getCanonicalBlocks(heights)
            : await Promise.all(heights.map((n) => reader.getBlock(n)));
        if (
            live.length !== group.length ||
            group.some((block, i) => !sameCanonicalBlock(block, live[i]!))
        )
            throw Error("Compact history header differs from canonical chain");
    }
}

/** Keep the public cache bounded by event-bearing heights, independent of the RPC span. */
export async function* compactPages(
    reader: ChainReader,
    protocol: Protocol,
    provider: ProtocolDataProvider,
    range: EventsRange,
    size: number,
    signal?: AbortSignal
): AsyncGenerator<PublicHistoryPage> {
    const rpc = provider as ProtocolRpcClient;
    const trusted = compactPublisher({ reader, protocol, protocolRpc: provider });
    const forward = range.direction === "forward";
    const options = signal ? { signal } : {};
    let expected = forward ? range.fromBlock : range.blockHash ? range.toBlock : undefined;
    for await (const { covered, blocks } of rpc.scanEvents(protocol.context, range, options)) {
        signal?.throwIfAborted();
        if (
            covered.from < range.fromBlock ||
            covered.through > range.toBlock ||
            covered.through < covered.from ||
            (expected !== undefined && (forward ? covered.from : covered.through) !== expected) ||
            (range.blockHash &&
                covered.through === range.toBlock &&
                covered.endHash !== range.blockHash.toLowerCase())
        )
            throw Error("Invalid compact history coverage");
        expected = forward ? covered.through + 1n : covered.from - 1n;
        const anchor = await reader.getBlock(covered.through);
        if (anchor.number !== covered.through || anchor.hash.toLowerCase() !== covered.endHash)
            throw Error("Compact history coverage anchor mismatch");
        let cursor = forward ? covered.from : covered.through;
        for (let offset = 0; offset < blocks.length || offset === 0; offset += size) {
            signal?.throwIfAborted();
            const batch = blocks.slice(offset, offset + size);
            const last = !blocks[offset + size];
            const from = forward ? cursor : last ? covered.from : batch.at(-1)!.height;
            const through = forward ? (last ? covered.through : batch.at(-1)!.height) : cursor;
            if (!forward) batch.reverse();
            const headers = batch.map(({ height, hash, parentHash, timestamp }) => ({
                number: height,
                hash,
                parentHash,
                timestamp,
            }));
            const logs: DeliveryEventLog[] = [];
            for (const block of batch)
                for (const tx of block.transactions)
                    for (const change of tx.changes)
                        if (
                            change.emitter.toLowerCase() ===
                            protocol.context.protocolAddress.toLowerCase()
                        )
                            logs.push({
                                address: change.emitter,
                                eventName: change.name,
                                args: change.args,
                                blockNumber: block.height,
                                blockHash: block.hash,
                                transactionHash: tx.txHash,
                                logIndex: change.logIndex,
                                removed: false,
                            });
            // Reject mismatched insertions/operations before publishing even public coverage.
            // WalletUpdater verifies membership only after local detection and decryption.
            extractDeliveryCandidates(logs, protocol.context, through);
            await verifyHeaders(reader, headers, signal);
            if (headers[0]?.number !== from) headers.unshift(await reader.getBlock(from));
            if (headers.at(-1)?.number !== through)
                headers.push(through === anchor.number ? anchor : await reader.getBlock(through));
            const block = headers.at(-1)!;
            if (
                headers[0]!.number !== from ||
                block.number !== through ||
                (through === anchor.number && !sameCanonicalBlock(block, anchor)) ||
                (!trusted && (await reader.getChainId()) !== protocol.context.chainId) ||
                !sameCanonicalBlock(anchor, await reader.getBlock(anchor.number))
            )
                throw Error("Compact history changed during synchronization");
            yield { fromBlock: from, block, headers, logs, receipts: [], verifiedPositions: [] };
            cursor = forward ? through + 1n : from - 1n;
        }
    }
}

/** A verified poll can expose a gap even if the selected interval is still
 * empty. Save the target separately from the discovery source and coverage. */
export async function retainCompactTarget(
    history: PublicHistory,
    store: WalletStore,
    scope: WalletScope,
    base: WalletState,
    observation: CompactHeads,
    signal?: AbortSignal
): Promise<WalletState> {
    const { indexedHead, knownHead, verifiedFinalized } = observation;
    const last = base.discoveryRanges?.at(-1)?.block ?? base.discoveryThrough;
    headerHashes([
        base.observedThrough,
        base.compactFinalized,
        base.compactIndexedHead,
        last,
        indexedHead,
        knownHead,
        verifiedFinalized,
    ]);
    if (
        !last ||
        base.invalidated ||
        (base.compactIndexedHead && base.compactIndexedHead.number >= indexedHead.number)
    )
        return base;
    const { reader } = history.options;
    if (
        (!compactPublisher(history.options) && (await reader.getChainId()) !== scope.chainId) ||
        !sameCanonicalBlock(indexedHead, await reader.getBlock(indexedHead.number))
    )
        throw Error("Compact target changed during observation");
    const point = { number: indexedHead.number, hash: indexedHead.hash };
    await store.transaction(scope, (draft) => {
        signal?.throwIfAborted();
        if (draft.revision !== base.revision) throw Error("wallet changed during target update");
        draft.compactIndexedHead = point;
    });
    return store.readSnapshot(scope);
}
