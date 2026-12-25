import {
    CompactHistoryPendingError,
    compactPublisher,
    compactPages,
    compactHeads,
    compactObservation,
    compactBackfill,
    type CompactHeads,
    compactTarget,
    compactSpan,
    historySource,
    type HistorySource,
} from "./compact";
export type { HistorySource } from "./compact";
import {
    createPreparationCapture,
    registerPreparationHistoryCapture,
} from "../sync/preparation-capture";
import { highestGap } from "./coverage";
import { headerHashes } from "./checkpoints";
import { readIndexedHead } from "../sync/indexed-head";
import type { ChainReader, CanonicalBlock, ProtocolDataProvider } from "@invisi-labs/protocol";
import type { Protocol } from "@invisi-labs/rpc";
import {
    extractDeliveryCandidates,
    readProtocolLogs,
    verifyMembership,
} from "@invisi-labs/sdk/session-support";
import {
    PublicHistoryStore,
    PublicHistoryPageError,
    historyPosition,
    publicScopeKey,
    type PublicHistoryScope,
    type PublicHistoryPage,
} from "./store";
export interface HistoryProgress {
    phase: "download" | "detect" | "decrypt" | "validate" | "commit" | "refresh";
    state: "processing" | "committed";
    target: bigint;
    publicThrough?: CanonicalBlock;
    accountThrough?: { number: bigint; hash: `0x${string}` };
    direction?: "forward" | "backward" | "credit-recovery";
    accountRanges?: import("./coverage").CoverageRange<import("../storage/state").Checkpoint>[];
}
export type HistoryProgressListener = (progress: HistoryProgress) => void;
export function reportProgress(
    listener: HistoryProgressListener | undefined,
    progress: HistoryProgress
): void {
    try {
        listener?.(structuredClone(progress));
    } catch {
        /* Observers cannot undo a committed batch. */
    }
}
export interface AcquiredHistoryPage {
    generation: number;
    page: PublicHistoryPage;
}
// A remaining compact cursor is transient, internal to the staged account scan.
// It is never serialized or treated as a checkpoint.
const continuations = new WeakMap<AcquiredHistoryPage, AsyncGenerator<PublicHistoryPage>>();
export interface PublicSyncOptions {
    /** Compact scans default to recent-first on resume and forward on explicit intervals. */
    direction?: "forward" | "backward";
    /** Pin an exact compact endpoint. Requires toBlock. */
    blockHash?: CanonicalBlock["hash"];
    fromBlock?: bigint;
    toBlock?: bigint;
    pageSize?: number;
    signal?: AbortSignal;
    onProgress?: HistoryProgressListener;
}
function subscribe<T>(task: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) return task;
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
        const abort = () => reject(signal.reason ?? new Error("history request aborted"));
        signal.addEventListener("abort", abort, { once: true });
        task.then(
            (value) => {
                signal.removeEventListener("abort", abort);
                if (!signal.aborted) resolve(value);
            },
            (error) => {
                signal.removeEventListener("abort", abort);
                reject(error);
            }
        );
    });
}
export function historyScope(
    protocol: Protocol,
    source: HistorySource = "receipts"
): PublicHistoryScope {
    return {
        ...protocol.context,
        runtimeCodeHash: protocol.deployment.protocol.runtimeCodeHash,
        deploymentBlock: protocol.deployment.protocol.fromBlock,
        ...(source === "compact" ? { compact: true } : {}),
    };
}
interface Coordinator {
    queue: Promise<unknown>;
    listeners: Set<HistoryProgressListener>;
}
const coordinators = new WeakMap<PublicHistoryStore, Map<string, Coordinator>>();
function observeHistoryPage(reader: ChainReader, headers: CanonicalBlock[], chainId: bigint) {
    const indexed = new Map(headers.map((header) => [header.number, header]));
    const blocks = new Map<bigint, Promise<CanonicalBlock>>();
    const roots = new Map<string, Promise<boolean>>();
    const observed = {
        getBlock(number: bigint) {
            let pending = blocks.get(number);
            if (!pending) {
                const header = indexed.get(number);
                pending = header ? Promise.resolve(header) : reader.getBlock(number);
                blocks.set(number, pending);
            }
            return pending;
        },
        async isKnownRoot(...args: Parameters<ChainReader["isKnownRoot"]>) {
            const [scope, tree, root, block] = args;
            const key = [
                scope.chainId,
                scope.protocolAddress.toLowerCase(),
                tree,
                root.toLowerCase(),
                block.number,
                block.hash.toLowerCase(),
                block.parentHash.toLowerCase(),
                block.timestamp,
            ].join(":");
            let pending = roots.get(key);
            if (!pending) {
                pending = reader.isKnownRoot(...args);
                roots.set(key, pending);
            }
            return pending;
        },
        ...(reader.getBlockByTag ? { getBlockByTag: reader.getBlockByTag.bind(reader) } : {}),
    };
    return {
        reader: observed,
        async fence(end: CanonicalBlock) {
            if ((await reader.getChainId()) !== chainId)
                throw Error("history chain changed during synchronization");
            const checked = new Map(blocks);
            checked.set(end.number, Promise.resolve(end));
            for (const [number, observation] of checked) {
                const before = await observation;
                const live = await reader.getBlock(number);
                if (
                    live.number !== before.number ||
                    live.hash !== before.hash ||
                    live.parentHash !== before.parentHash ||
                    live.timestamp !== before.timestamp
                )
                    throw Error("canonical history changed during synchronization");
            }
        },
    };
}

/** One coordinator is shared by all accounts using the same public store/deployment. */
export class PublicHistory {
    readonly scope: PublicHistoryScope;
    readonly source: HistorySource;
    readonly key: string;
    readonly #preparationCapture = createPreparationCapture();
    #coordinator: Coordinator;
    constructor(
        readonly options: {
            store: PublicHistoryStore;
            protocol: Protocol;
            reader: ChainReader;
            protocolRpc: ProtocolDataProvider;
            source?: HistorySource;
        }
    ) {
        registerPreparationHistoryCapture(this, this.#preparationCapture);
        this.source = historySource(options.reader, options.protocolRpc, options.source);
        this.scope = Object.freeze(historyScope(options.protocol, this.source));
        this.key = publicScopeKey(this.scope);
        let scopes = coordinators.get(options.store);
        if (!scopes) {
            scopes = new Map();
            coordinators.set(options.store, scopes);
        }
        let coordinator = scopes.get(this.key);
        if (!coordinator) {
            coordinator = { queue: Promise.resolve(), listeners: new Set() };
            scopes.set(this.key, coordinator);
        }
        this.#coordinator = coordinator;
    }
    snapshot() {
        return this.options.store.snapshot(this.scope);
    }
    async synchronize(options: PublicSyncOptions = {}): Promise<CanonicalBlock> {
        options.signal?.throwIfAborted();
        const listener = options.onProgress
            ? (progress: HistoryProgress) => options.onProgress!(progress)
            : undefined;
        if (listener) this.#coordinator.listeners.add(listener);
        // Compact cursor streams belong to a single queued request. The next
        // subscriber resumes from coverage already committed by earlier requests.
        const { signal: _signal, onProgress: _progress, ...range } = options;
        const task = this.#coordinator.queue.then(() => {
            if (this.source === "compact")
                return this.synchronizeCompact({
                    ...range,
                    ...(_signal ? { signal: _signal } : {}),
                });
            if (range.blockHash !== undefined || range.direction !== undefined)
                throw Error("Compact options require compact history");
            return range.fromBlock === undefined
                ? this.synchronizeResume(range)
                : this.synchronizeRange(range);
        });
        this.#coordinator.queue = task.catch(() => {});
        try {
            return await subscribe(task, options.signal);
        } finally {
            if (listener) this.#coordinator.listeners.delete(listener);
        }
    }
    /** A page can be consumed even when its old block range is not retained by the cache. */
    async acquirePage(
        from: bigint,
        to: bigint,
        options: Omit<PublicSyncOptions, "fromBlock" | "toBlock"> = {}
    ): Promise<AcquiredHistoryPage> {
        options.signal?.throwIfAborted();
        const listener = options.onProgress
            ? (progress: HistoryProgress) => options.onProgress!(progress)
            : undefined;
        if (listener) this.#coordinator.listeners.add(listener);
        const { signal: _signal, onProgress: _progress, ...settings } = options;
        const task = this.#coordinator.queue.then(async () => {
            if (this.source === "compact") {
                const continuation = this.compactRange({
                    ...settings,
                    ...(_signal ? { signal: _signal } : {}),
                    fromBlock: from,
                    toBlock: to,
                });
                const first = await continuation.next();
                if (first.done) throw new CompactHistoryPendingError();
                const acquired = {
                    page: first.value,
                    generation: (await this.snapshot()).generation,
                };
                continuations.set(acquired, continuation);
                return acquired;
            }
            let acquired: AcquiredHistoryPage | undefined;
            await this.synchronizeRange(
                { ...settings, fromBlock: from, toBlock: to },
                (page, generation) => {
                    acquired = { page, generation };
                }
            );
            if (!acquired) throw Error("requested history page unavailable");
            return acquired;
        });
        this.#coordinator.queue = task.catch(() => {});
        try {
            return await subscribe(task, options.signal);
        } finally {
            if (listener) this.#coordinator.listeners.delete(listener);
        }
    }
    private report(
        phase: HistoryProgress["phase"],
        state: HistoryProgress["state"],
        target: bigint,
        publicThrough?: CanonicalBlock
    ) {
        for (const listener of this.#coordinator.listeners)
            reportProgress(listener, {
                phase,
                state,
                target,
                ...(publicThrough ? { publicThrough } : {}),
            });
    }
    async validateCanonical() {
        const task = this.#coordinator.queue.then(() => this.reconcile());
        this.#coordinator.queue = task.catch(() => {});
        return task;
    }
    private async reconcile() {
        const { reader, store } = this.options,
            before = await this.snapshot();
        // Always validate the old floor and public observations *before* accepting
        // a newer finalized tag. The new finality may already be past a fork.
        const stable = this.scope.compact ? before.verifiedFinalized : undefined;
        if (stable) {
            const header = await reader.getBlock(stable.number);
            if (header.number !== stable.number || header.hash !== stable.hash)
                throw Error("Compact finalized checkpoint conflict");
        }
        const recorded = [
            ...(this.scope.compact && before.indexedHead ? [before.indexedHead] : []),
            ...(before.through ? [before.through] : []),
            ...(before.compactTip ? [before.compactTip] : []),
            ...(before.coverage ?? []).map((range) => range.block),
            ...before.pages
                .filter((p, i) => before.pages[i + 1]?.fromBlock !== p.block.number + 1n)
                .map((p) => p.block),
        ];
        // Only the previously authenticated floor can seal earlier observations.
        // A newly advanced finalized tag must not hide a fork in the old tail.
        // Keep local hash/parent conflicts fatal, including after cache eviction.
        if (stable)
            headerHashes(
                [stable, ...recorded.filter((a) => a.number <= stable.number)],
                "Compact history conflicts with finalized data"
            );
        const anchors = [
            ...new Map(
                recorded
                    .filter((anchor) => !stable || anchor.number > stable.number)
                    .map((anchor) => [`${anchor.number}:${anchor.hash}`, anchor])
            ).values(),
        ];
        const batch = reader.getCanonicalBlocks;
        const width = batch ? 20 : 8;
        let mismatch: bigint | undefined;
        for (let offset = 0; offset < anchors.length; offset += width) {
            const group = anchors.slice(offset, offset + width);
            const numbers = group.map((anchor) => anchor.number);
            const blocks = batch
                ? await batch.call(reader, numbers)
                : await Promise.all(numbers.map((number) => reader.getBlock(number)));
            if (
                blocks.length !== numbers.length ||
                numbers.some((number, i) => blocks[i]?.number !== number)
            )
                throw Error("invalid canonical history headers");
            for (const [i, anchor] of group.entries())
                if (
                    blocks[i]!.hash !== anchor.hash &&
                    (mismatch === undefined || anchor.number < mismatch)
                )
                    mismatch = anchor.number;
            if (!this.scope.compact && mismatch !== undefined) break;
        }
        if (mismatch === undefined) return before;
        if (stable && stable.number >= this.scope.deploymentBlock) {
            return store.rewind(this.scope, stable.number, stable, before.revision);
        }
        let ancestor = this.scope.deploymentBlock - 1n;
        let ancestorBlock: CanonicalBlock | undefined;
        outer: for (const reference of [...before.pages].reverse()) {
            let page: PublicHistoryPage;
            try {
                page = await store.read(reference);
            } catch (error) {
                if (error instanceof PublicHistoryPageError) {
                    await store.discard(this.scope, reference);
                    continue;
                }
                throw error;
            }
            for (const block of [...page.headers].reverse()) {
                if (
                    (!this.scope.compact || block.number < mismatch) &&
                    (await reader.getBlock(block.number)).hash === block.hash
                ) {
                    ancestor = block.number;
                    ancestorBlock = block;
                    break outer;
                }
            }
        }
        return store.rewind(
            this.scope,
            ancestor,
            ancestorBlock,
            this.scope.compact ? before.revision : undefined
        );
    }
    private async readAndObserveHead(): Promise<CanonicalBlock | null> {
        const { reader, protocolRpc, protocol } = this.options;
        const heads:
            { indexedHead: CanonicalBlock | null; knownHead: CanonicalBlock | null } | undefined =
            "getHistoryHeads" in protocolRpc && typeof protocolRpc.getHistoryHeads === "function"
                ? await protocolRpc.getHistoryHeads(protocol.context, reader)
                : undefined;
        if (heads) {
            if (heads.indexedHead && heads.knownHead)
                await this.storeObservedHeads(heads.indexedHead, heads.knownHead);
            return heads.indexedHead;
        }
        const indexed = await readIndexedHead(protocolRpc, protocol.context);
        await this.observeHead(indexed);
        return indexed;
    }

    private async observeHead(indexedHead: CanonicalBlock | null) {
        if (!indexedHead) return;
        const reader = this.options.reader,
            indexed = await reader.getBlock(indexedHead.number);
        if (indexed.hash !== indexedHead.hash)
            throw Error("Protocol RPC indexed head is not canonical");
        const height =
            typeof reader.getLatestBlockNumber === "function"
                ? await reader.getLatestBlockNumber()
                : indexed.number;
        const known = height > indexed.number ? await reader.getBlock(height) : indexed;
        await this.storeObservedHeads(indexed, known);
    }
    private async storeObservedHeads(
        indexed: CanonicalBlock,
        known: CanonicalBlock,
        stable?: CanonicalBlock,
        generation?: number,
        revision?: number
    ) {
        await this.options.store.noteHead(this.scope, indexed, known, stable, generation, revision);
        if (this.#preparationCapture) this.#preparationCapture.anchor = structuredClone(known);
    }
    private async synchronizeCompact(settings: PublicSyncOptions) {
        let highest: CanonicalBlock | undefined;
        for await (const page of this.compactRange(settings)) {
            if (!highest || page.block.number > highest.number) highest = page.block;
        }
        if (settings.fromBlock === undefined) {
            const state = await this.snapshot();
            const target =
                state.indexedHead && !settings.blockHash
                    ? compactTarget(
                          this.scope.deploymentBlock,
                          settings.toBlock ?? state.indexedHead.number,
                          state.compactTip?.number ?? state.indexedHead.number
                      )
                    : (settings.toBlock ?? state.indexedHead?.number);
            if (target !== undefined) {
                const range = state.coverage?.filter((r) => r.fromBlock <= target).at(-1);
                if (range && (highest || range.block.number >= target))
                    highest =
                        range.block.number <= target
                            ? range.block
                            : await this.options.reader.getBlock(target);
            }
        }
        if (!highest) throw new CompactHistoryPendingError();
        if ((await this.options.reader.getBlock(highest.number)).hash !== highest.hash) {
            await this.reconcile();
            throw Error("Canonical history changed during compact synchronization");
        }
        return highest;
    }

    /** A single cursor stream handles each missing span, even across local account commits. */
    private async *compactRange(
        settings: PublicSyncOptions & {
            [compactObservation]?: CompactHeads;
            [compactBackfill]?: boolean;
        }
    ): AsyncGenerator<PublicHistoryPage> {
        const { protocol, reader, protocolRpc, store } = this.options;
        settings.signal?.throwIfAborted();
        const size = settings.pageSize ?? 100;
        if (!Number.isSafeInteger(size) || size < 1 || size > 256)
            throw Error("public page size must be 1..256");
        // Pinned discovery validates the deployment in the same batch as the
        // numbered heads. Independent readers still authenticate separately.
        const trusted = compactPublisher(this.options);
        if (!trusted)
            await protocol.validateDeployment(this.#preparationCapture?.reader(reader) ?? reader);
        const prior = trusted ? undefined : await this.reconcile();
        // Pinning an endpoint must not force a read beyond the local reader.
        // Only automatic discovery can shorten the requested range.
        const observation =
            settings[compactObservation] ??
            (await compactHeads(
                this.options,
                settings.signal,
                settings.blockHash && settings.toBlock !== undefined
                    ? { pinnedEnd: settings.toBlock }
                    : {}
            ));
        const previous = prior ?? (await this.reconcile());
        const { generation } = previous;
        const { indexedHead: head, knownHead } = observation;
        // Without a latest tag the pinned value is only a request bound.
        // Do not replace a newer observed head with a historical endpoint.
        const naturalBound =
            !settings.blockHash || typeof reader.getLatestBlockNumber === "function";
        if (naturalBound) {
            // Status can arrive from a different branch than the one we checked
            // before polling. Validate the old coverage again before moving its
            // rollback floor, then commit only against that exact revision.
            const stable = observation.verifiedFinalized;
            const advancing =
                stable &&
                (!previous.verifiedFinalized || stable.number > previous.verifiedFinalized.number);
            const checked =
                previous.revision &&
                !settings[compactObservation] &&
                (advancing || previous.indexedHead?.hash !== head.hash)
                    ? await this.reconcile()
                    : previous;
            if (checked.generation !== generation)
                throw Error("Canonical history changed during compact observation");
            if (advancing && (await reader.getBlock(stable.number)).hash !== stable.hash)
                throw Error("Compact finalized header mismatch");
            await this.storeObservedHeads(head, knownHead, stable, generation, checked.revision);
        }
        const lower = settings.fromBlock ?? this.scope.deploymentBlock;
        let target = settings.toBlock ?? head.number;
        if (
            typeof lower !== "bigint" ||
            typeof target !== "bigint" ||
            lower < this.scope.deploymentBlock ||
            (settings.toBlock !== undefined && target < lower) ||
            target > BigInt(Number.MAX_SAFE_INTEGER)
        )
            throw Error("Invalid compact history range");
        if (settings.blockHash === undefined) target = compactTarget(lower, target, head.number);
        if (
            settings.blockHash !== undefined &&
            (settings.toBlock === undefined ||
                !/^0x[0-9a-fA-F]{64}$/.test(settings.blockHash) ||
                BigInt(settings.blockHash) === 0n ||
                (await reader.getBlock(target)).hash.toLowerCase() !==
                    settings.blockHash.toLowerCase())
        )
            throw Error("Invalid compact history endpoint");
        const direction =
            settings.direction ?? (settings.fromBlock === undefined ? "backward" : "forward");
        if (direction !== "forward" && direction !== "backward")
            throw Error("Invalid compact history direction");
        const forward = direction === "forward";
        const reachesHead = naturalBound && target === head.number;
        if (reachesHead) {
            const current = await this.snapshot();
            const verified = current.coverage?.at(-1)?.block;
            if (
                !current.compactTip &&
                verified?.number === head.number &&
                verified.hash === head.hash
            )
                await store.confirmCompactTip(this.scope, generation, verified);
        }
        const joined = !forward && settings[compactBackfill] === true;
        let cursor = forward ? lower : target;
        plan: while (cursor >= lower && cursor <= target) {
            settings.signal?.throwIfAborted();
            let state = await this.snapshot();
            if (state.generation !== generation) throw Error("public history generation changed");
            const cached =
                settings.fromBlock === undefined
                    ? undefined
                    : state.pages.find((p) => p.fromBlock <= cursor && p.block.number >= cursor);
            if (cached) {
                let page: PublicHistoryPage;
                try {
                    page = await store.read(cached);
                } catch (error) {
                    if (!(error instanceof PublicHistoryPageError)) throw error;
                    await store.discard(this.scope, cached);
                    continue;
                }
                const from = forward ? cursor : cached.fromBlock < lower ? lower : cached.fromBlock;
                const end = !forward
                    ? cursor
                    : cached.block.number > target
                      ? target
                      : cached.block.number;
                const block =
                    page.headers.find((h) => h.number === end) ?? (await reader.getBlock(end));
                if (block.number !== end || page.receipts.length || page.verifiedPositions.length)
                    throw Error("Invalid compact cache page");
                yield {
                    ...page,
                    fromBlock: from,
                    block,
                    headers: [
                        ...page.headers.filter((h) => h.number >= from && h.number < end),
                        block,
                    ],
                    logs: page.logs.filter(
                        (log) => log.blockNumber! >= from && log.blockNumber! <= end
                    ),
                };
                cursor = forward ? end + 1n : from - 1n;
                continue;
            }
            // A public resume can skip evicted, already-verified ranges. Account scans
            // supply explicit bounds and refill the missing pages for local processing.
            const ranges =
                settings.fromBlock === undefined
                    ? (state.coverage ?? [])
                    : joined
                      ? []
                      : state.pages;
            const done = ranges.find((p) => p.fromBlock <= cursor && p.block.number >= cursor);
            if (done) {
                cursor = forward ? done.block.number + 1n : done.fromBlock - 1n;
                continue;
            }
            let fromBlock = forward ? cursor : cursor - compactSpan + 1n;
            let toBlock = forward ? cursor + compactSpan - 1n : cursor;
            if (fromBlock < lower) fromBlock = lower;
            if (toBlock > target) toBlock = target;
            for (const range of ranges) {
                if (forward && range.fromBlock > cursor && range.fromBlock <= toBlock)
                    toBlock = range.fromBlock - 1n;
                if (!forward && range.block.number < cursor && range.block.number >= fromBlock)
                    fromBlock = range.block.number + 1n;
            }
            this.report("download", "processing", target, state.through);
            const query = {
                fromBlock,
                toBlock,
                direction,
                ...(settings.blockHash
                    ? {
                          blockHash:
                              toBlock === target
                                  ? settings.blockHash
                                  : (await reader.getBlock(toBlock)).hash,
                      }
                    : {}),
            };
            const before = cursor;
            const readsTip = reachesHead && toBlock === target;
            let last: CanonicalBlock | undefined;
            for await (const page of compactPages(
                reader,
                protocol,
                protocolRpc,
                query,
                size,
                settings.signal
            )) {
                this.report("validate", "processing", target, state.through);
                settings.signal?.throwIfAborted();
                state = await store.append(
                    this.scope,
                    page,
                    generation,
                    joined ? state.revision : undefined
                );
                // In reverse order the first complete interval starts at the
                // service's accepted endpoint, even when it clips the request.
                if (readsTip && !forward && !last)
                    await store.confirmCompactTip(this.scope, generation, page.block);
                last = page.block;
                this.report("commit", "committed", target, state.through);
                cursor = forward ? page.block.number + 1n : page.fromBlock - 1n;
                yield page;
                // Account decryption releases the queue between pages. Another session
                // may have filled part of the outstanding span in the meantime. Replan
                // only that span, without writing an overlapping page or losing the edge.
                const start = forward ? cursor : fromBlock;
                const end = forward ? toBlock : cursor;
                if (start <= end) {
                    const latest = await this.snapshot();
                    if (latest.generation !== generation)
                        throw Error("public history generation changed");
                    if (
                        latest.revision !== state.revision &&
                        latest.pages.some(
                            (cached) => cached.fromBlock <= end && cached.block.number >= start
                        )
                    ) {
                        await this.reconcile();
                        continue plan;
                    }
                }
            }
            if (readsTip) {
                settings.signal?.throwIfAborted();
                // A forward page can have a continuation. Only normal exhaustion
                // of the complete stream certifies a clipped forward endpoint.
                if (forward && last) await store.confirmCompactTip(this.scope, generation, last);
                if (!last && (!state.compactTip || state.compactTip.number + 1n < fromBlock)) {
                    // A verified adjacent prefix plus an clipped suffix can
                    // establish the tip. An arbitrary empty response cannot.
                    const verified = state.coverage?.at(-1)?.block;
                    const checkpoint = observation.checkpoint;
                    if (verified && verified.number + 1n === fromBlock)
                        await store.confirmCompactTip(this.scope, generation, verified);
                    else if (
                        checkpoint &&
                        checkpoint.number + 1n === fromBlock &&
                        observation.generation === generation
                    ) {
                        const anchor = await reader.getBlock(checkpoint.number);
                        if (anchor.number !== checkpoint.number || anchor.hash !== checkpoint.hash)
                            throw Error("Compact account checkpoint changed");
                        settings.signal?.throwIfAborted();
                        await store.confirmCompactTip(this.scope, generation, anchor);
                    }
                }
            }
            // The index can clip the high suffix or leave the entire range
            // pending. Do not immediately retry that gap against the same index.
            if (
                cursor === before ||
                (forward && cursor <= toBlock) ||
                (!forward && cursor >= fromBlock)
            ) {
                if (settings.blockHash) throw Error("Incomplete exact compact history");
                if (forward) break;
                // No overlap at the tip leaves older ranges eligible for recovery.
                // Move the request cursor only. Never publish the skipped heights.
                cursor = fromBlock - 1n;
            }
        }
    }

    private async *compactAccountPages(
        from: bigint,
        to: bigint,
        direction: "forward" | "backward",
        refill: Pick<PublicSyncOptions, "pageSize" | "signal" | "onProgress">,
        staged?: AcquiredHistoryPage
    ): AsyncGenerator<PublicHistoryPage> {
        const { generation } = await this.snapshot();
        const continuation = staged && continuations.get(staged);
        const stream =
            continuation ??
            this.compactRange({
                fromBlock: from,
                toBlock: to,
                direction,
                ...refill,
            });
        let first = continuation ? staged : undefined;
        while (true) {
            refill.signal?.throwIfAborted();
            const next = first;
            first = undefined;
            if (next && next.generation !== generation)
                throw Error("public history generation changed");
            const listener = refill.onProgress
                ? (p: HistoryProgress) => refill.onProgress!(p)
                : undefined;
            if (listener) this.#coordinator.listeners.add(listener);
            let page: PublicHistoryPage;
            try {
                const task = this.#coordinator.queue.then(async () => {
                    if ((await this.snapshot()).generation !== generation)
                        throw Error("public history generation changed");
                    if (next) return next.page;
                    const result = await stream.next();
                    if ((await this.snapshot()).generation !== generation)
                        throw Error("public history generation changed");
                    return result.done ? undefined : result.value;
                });
                this.#coordinator.queue = task.catch(() => {});
                const value = await subscribe(task, refill.signal);
                if (!value) return;
                page = value;
            } finally {
                if (listener) this.#coordinator.listeners.delete(listener);
            }
            if (page.fromBlock < from || page.block.number > to)
                throw Error("Compact page outside account range");
            yield page;
        }
    }

    private async synchronizeResume(
        settings: Omit<PublicSyncOptions, "signal" | "onProgress">
    ): Promise<CanonicalBlock> {
        const size = settings.pageSize ?? 100;
        if (!Number.isInteger(size) || size < 1 || size > 256)
            throw Error("public page size must be 1..256");
        await this.options.protocol.validateDeployment(
            this.#preparationCapture?.reader(this.options.reader) ?? this.options.reader
        );
        const before = await this.reconcile();
        const indexedHead = await this.readAndObserveHead();
        const target = settings.toBlock ?? indexedHead?.number;
        if (
            target === undefined ||
            !indexedHead ||
            target < this.scope.deploymentBlock ||
            target > indexedHead.number
        )
            throw Error("invalid public history range");
        const block = await this.options.reader.getBlock(target);
        const highest = before.coverage?.at(-1)?.block.number ?? before.pages.at(-1)?.block.number;
        const start =
            highest === undefined
                ? target - BigInt(size) + 1n > this.scope.deploymentBlock
                    ? target - BigInt(size) + 1n
                    : this.scope.deploymentBlock
                : highest + 1n;
        if (start <= target)
            await this.synchronizeRange(
                { ...settings, fromBlock: start, toBlock: target },
                undefined,
                indexedHead
            );
        while (true) {
            const state = await this.snapshot();
            const gap = highestGap(state.coverage ?? [], this.scope.deploymentBlock, target);
            if (!gap) break;
            const from =
                gap.toBlock - BigInt(size) + 1n > gap.fromBlock
                    ? gap.toBlock - BigInt(size) + 1n
                    : gap.fromBlock;
            await this.synchronizeRange(
                { ...settings, fromBlock: from, toBlock: gap.toBlock },
                undefined,
                indexedHead
            );
        }
        if ((await this.options.reader.getBlock(target)).hash !== block.hash)
            throw Error("canonical history changed during synchronization");
        return block;
    }
    private async synchronizeRange(
        settings: Omit<PublicSyncOptions, "signal" | "onProgress">,
        capture?: (page: PublicHistoryPage, generation: number) => void,
        observation?: CanonicalBlock
    ) {
        const { protocol, protocolRpc, store } = this.options;
        const reader = this.#preparationCapture?.reader(this.options.reader) ?? this.options.reader;
        const size = settings.pageSize ?? 100;
        if (!Number.isSafeInteger(size) || size < 1 || size > 256)
            throw Error("public page size must be 1..256");
        await protocol.validateDeployment(reader);
        const original = await this.snapshot();
        let snapshot = await this.reconcile();
        const indexedHead = observation ?? (await this.readAndObserveHead());
        if (!indexedHead) throw Error("Protocol RPC has not indexed history");
        const target = settings.toBlock ?? indexedHead.number;
        let cursor =
            settings.fromBlock ??
            (snapshot.through ? snapshot.through.number + 1n : this.scope.deploymentBlock);
        if (snapshot.generation !== original.generation)
            cursor =
                cursor < (snapshot.through?.number ?? this.scope.deploymentBlock - 1n) + 1n
                    ? cursor
                    : (snapshot.through?.number ?? this.scope.deploymentBlock - 1n) + 1n;
        if (
            typeof cursor !== "bigint" ||
            typeof target !== "bigint" ||
            cursor < this.scope.deploymentBlock ||
            target > indexedHead.number
        )
            throw Error("invalid public history range");
        if (target < this.scope.deploymentBlock) throw Error("public target precedes deployment");
        const targetBlock = await reader.getBlock(target);
        if (targetBlock.number !== target) throw Error("wrong public history target");
        while (cursor <= target) {
            snapshot = await this.snapshot();
            const cached = snapshot.pages.find(
                (p) => p.fromBlock <= cursor && p.block.number >= cursor
            );
            if (cached) {
                try {
                    const page = await store.read(cached);
                    if (capture) {
                        capture(page, snapshot.generation);
                        break;
                    }
                    cursor = cached.block.number + 1n;
                    continue;
                } catch (error) {
                    if (!(error instanceof PublicHistoryPageError)) throw error;
                    await store.discard(this.scope, cached);
                    continue;
                }
            }
            let end = cursor + BigInt(size) - 1n;
            if (end > target) end = target;
            const next = snapshot.pages.find((p) => p.fromBlock > cursor);
            if (next && next.fromBlock <= end) end = next.fromBlock - 1n;
            this.report("download", "processing", target, snapshot.through);
            const headers: CanonicalBlock[] = [];
            const width = reader.getBlocks ? 256n : 8n;
            for (let start = cursor; start <= end; start += width) {
                const count = Number(end - start + 1n < width ? end - start + 1n : width);
                const numbers = Array.from({ length: count }, (_, index) => start + BigInt(index));
                const batch = reader.getBlocks
                    ? await reader.getBlocks(numbers)
                    : await Promise.all(numbers.map((n) => reader.getBlock(n)));
                if (batch.length !== count) throw Error("incomplete public history headers");
                for (let index = 0; index < batch.length; index++) {
                    const header = batch[index]!;
                    if (
                        header.number !== start + BigInt(index) ||
                        (headers.length && header.parentHash !== headers.at(-1)!.hash)
                    )
                        throw Error("noncanonical public history headers");
                    headers.push(header);
                }
            }
            const observed = observeHistoryPage(reader, headers, protocol.context.chainId);
            const batchRpc: ProtocolDataProvider =
                "withHistoryReader" in protocolRpc &&
                typeof protocolRpc.withHistoryReader === "function"
                    ? protocolRpc.withHistoryReader(this.options.reader, observed.reader)
                    : protocolRpc;
            const range = { fromBlock: cursor, toBlock: end };
            const { notes, credits } = batchRpc.getHistoryUpdates
                ? await batchRpc.getHistoryUpdates(protocol.context, range)
                : await Promise.all([
                      batchRpc.getNoteUpdates(protocol.context, range),
                      batchRpc.getCreditTransitions(protocol.context, range),
                  ]).then(([notes, credits]) => ({ notes, credits }));
            const block = headers.at(-1)!;
            if (
                notes.block.number !== end ||
                credits.block.number !== end ||
                notes.block.hash !== block.hash ||
                credits.block.hash !== block.hash
            )
                throw Error("Protocol RPC business query anchors differ");
            const hashes = [
                ...new Set([
                    ...notes.notes.map((n) => n.transactionHash),
                    ...credits.transitions.map((c) => c.transactionHash),
                ]),
            ];
            if (hashes.length > 2048)
                throw Error("public history page too dense; reduce page size");
            const receipts: PublicHistoryPage["receipts"] = [];
            this.report("validate", "processing", target, snapshot.through);
            for (const hash of hashes) {
                const receipt = await reader.getReceipt(hash);
                if (
                    !receipt ||
                    receipt.status !== "success" ||
                    receipt.transactionHash.toLowerCase() !== hash.toLowerCase() ||
                    receipt.block.number < cursor ||
                    receipt.block.number > end ||
                    headers[Number(receipt.block.number - cursor)]!.hash !== receipt.block.hash
                )
                    throw Error("invalid canonical public receipt");
                receipts.push(receipt);
            }
            const logs = receipts.flatMap((r) =>
                readProtocolLogs(r, protocol.context.protocolAddress)
            );
            const candidates = new Map(
                extractDeliveryCandidates(logs, protocol.context, end).map((candidate) => [
                    historyPosition(candidate.treeId, candidate.leafIndex, candidate.commitment),
                    candidate,
                ])
            );
            const positions = [...candidates];
            const verified: {
                candidate: (typeof positions)[number][1];
                proof: Awaited<ReturnType<ProtocolDataProvider["getMembership"]>>;
            }[] = [];
            for (let offset = 0; offset < positions.length; offset += 256) {
                const batch = positions.slice(offset, offset + 256);
                const proofs = await batchRpc.getMemberships?.(
                    protocol.context,
                    batch.map(([, candidate]) => candidate),
                    block
                );
                if (proofs && proofs.length !== batch.length)
                    throw Error("incomplete public membership batch");
                for (const [index, [, candidate]] of batch.entries()) {
                    const proof = proofs
                        ? proofs[index]!
                        : await batchRpc.getMembership(protocol.context, candidate, block);
                    await verifyMembership(
                        observed.reader,
                        { ...protocol.context, tokenAddress: candidate.tokenAddress },
                        block,
                        candidate,
                        proof
                    );
                    verified.push({ candidate, proof });
                }
            }
            if (end === target && block.hash !== targetBlock.hash)
                throw Error("canonical history changed during synchronization");
            await observed.fence(block);
            const page = {
                fromBlock: cursor,
                block,
                headers,
                receipts,
                logs,
                verifiedPositions: positions.map(([key]) => key),
            };
            snapshot = await store.append(this.scope, page, snapshot.generation);
            for (const { candidate, proof } of verified)
                this.#preparationCapture?.rememberMembership(candidate, proof);
            this.report("commit", "committed", target, snapshot.through);
            if (capture) {
                capture(page, snapshot.generation);
                break;
            }
            cursor = end + 1n;
        }
        if ((await reader.getBlock(target)).hash !== targetBlock.hash)
            throw Error("canonical history changed during synchronization");
        return targetBlock;
    }
    /** Offline reads never download missing/evicted pages. */
    async *pages(
        from: bigint,
        to: bigint,
        refill?: { pageSize?: number; signal?: AbortSignal; onProgress?: HistoryProgressListener },
        staged?: AcquiredHistoryPage
    ): AsyncGenerator<PublicHistoryPage> {
        if (this.source === "compact" && refill) {
            yield* this.compactAccountPages(from, to, "forward", refill, staged);
            return;
        }
        let cursor = from;
        const generation = (await this.snapshot()).generation;
        while (cursor <= to) {
            if ((await this.snapshot()).generation !== generation)
                throw Error("public history generation changed");
            let page = await this.options.store.pageAt(this.scope, cursor);
            if (
                !page &&
                staged?.generation === generation &&
                staged.page.fromBlock <= cursor &&
                staged.page.block.number >= cursor
            )
                page = staged.page;
            staged = undefined;
            if (!page && refill) {
                const size = refill.pageSize ?? 100;
                const end = cursor + BigInt(size) - 1n;
                const acquired = await this.acquirePage(cursor, end < to ? end : to, {
                    pageSize: size,
                    ...(refill.signal ? { signal: refill.signal } : {}),
                    ...(refill.onProgress ? { onProgress: refill.onProgress } : {}),
                });
                if ((await this.snapshot()).generation !== generation)
                    throw Error("public history generation changed");
                if (acquired.generation !== generation)
                    throw Error("public history generation changed");
                page = acquired.page;
            }
            if (!page)
                throw Error(
                    `public history unavailable at ${cursor}; synchronize the missing range`
                );
            const end = page.block.number < to ? page.block.number : to;
            const block = page.headers.find((h) => h.number === end);
            if (!block) throw Error("public history slice anchor unavailable offline");
            yield {
                ...page,
                fromBlock: cursor,
                block,
                headers: page.headers.filter((h) => h.number >= cursor && h.number <= end),
                receipts: page.receipts.filter(
                    (r) => r.block.number >= cursor && r.block.number <= end
                ),
                logs: page.logs.filter(
                    (l) => l.blockNumber != null && l.blockNumber >= cursor && l.blockNumber <= end
                ),
            };
            cursor = end + 1n;
        }
    }
    async *pagesReverse(
        from: bigint,
        to: bigint,
        refill?: { pageSize?: number; signal?: AbortSignal; onProgress?: HistoryProgressListener },
        staged?: AcquiredHistoryPage
    ): AsyncGenerator<PublicHistoryPage> {
        if (this.source === "compact" && refill) {
            yield* this.compactAccountPages(from, to, "backward", refill, staged);
            return;
        }
        let cursor = to;
        const generation = (await this.snapshot()).generation;
        while (cursor >= from) {
            const snapshot = await this.snapshot();
            if (snapshot.generation !== generation)
                throw Error("public history generation changed");
            let page = await this.options.store.pageAt(this.scope, cursor);
            if (
                !page &&
                staged?.generation === generation &&
                staged.page.fromBlock <= cursor &&
                staged.page.block.number >= cursor
            )
                page = staged.page;
            staged = undefined;
            if (!page && refill) {
                const size = refill.pageSize ?? 100;
                let start = cursor - BigInt(size) + 1n > from ? cursor - BigInt(size) + 1n : from;
                const older = snapshot.pages
                    .filter((p) => p.block.number < cursor && p.block.number >= start)
                    .at(-1);
                if (older) start = older.block.number + 1n;
                const acquired = await this.acquirePage(start, cursor, {
                    pageSize: Number(cursor - start + 1n),
                    ...(refill.signal ? { signal: refill.signal } : {}),
                    ...(refill.onProgress ? { onProgress: refill.onProgress } : {}),
                });
                if (acquired.generation !== generation)
                    throw Error("public history generation changed");
                page = acquired.page;
                if (page.block.number < cursor)
                    throw Error("backward history page does not reach requested cursor");
            }
            if (!page)
                throw Error(
                    `public history unavailable at ${cursor}; synchronize the missing range`
                );
            const start = page.fromBlock > from ? page.fromBlock : from;
            const block = page.headers.find((h) => h.number === cursor);
            if (!block) throw Error("backward history anchor missing");
            yield {
                ...page,
                fromBlock: start,
                block,
                headers: page.headers.filter((h) => h.number >= start && h.number <= cursor),
                receipts: page.receipts.filter(
                    (r) => r.block.number >= start && r.block.number <= cursor
                ),
                logs: page.logs.filter(
                    (l) =>
                        l.blockNumber != null && l.blockNumber >= start && l.blockNumber <= cursor
                ),
            };
            cursor = start - 1n;
        }
    }
    async pruneBefore(number: bigint) {
        const task = this.#coordinator.queue.then(() =>
            this.options.store.pruneBefore(this.scope, number)
        );
        this.#coordinator.queue = task.catch(() => {});
        return task;
    }
}
