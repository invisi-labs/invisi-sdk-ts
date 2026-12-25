import {
    compactPublisher,
    compactHeads,
    compactTarget,
    CompactHistoryPendingError,
    retainCompactTarget,
} from "./compact";
import {
    createPreparationCapture,
    preparationHistoryCapture,
    type PreparationCapture,
} from "../sync/preparation-capture";
import { retainPreparationSnapshot } from "../sync/preparation-snapshot";
import {
    offlineRebuildCheckpoint,
    publicHistoryChanged,
    receiptAuditRequired,
    recoverCompactWallet,
    reconcileCompactWallet,
} from "./rewind";
import { priorityPages, accountCoverage, firstScanRange } from "./scan-order";
import { authenticatedDecryptor, type DeliveryDecryptor } from "@invisi-labs/primitives";
import type { ChainReader, CanonicalBlock, ProtocolDataProvider } from "@invisi-labs/protocol";
import type { WalletSessionInfrastructure } from "../operations/operation-types";
import {
    walletBalances,
    type WalletScope,
    type WalletStore,
    type WalletState,
} from "../storage/state";
import { WalletUpdater, type CandidatePage } from "../sync/WalletUpdater";
import { certifyHistoryBatch } from "./authentication";
import {
    PublicHistory,
    reportProgress,
    type HistoryProgressListener,
    type AcquiredHistoryPage,
} from "./history";
import type { RefreshResult } from "../sync/refresh";

export interface AccountScanOptions {
    /** Skip transaction prewarming and invalidate any previous preparation snapshot. */
    inventoryOnly?: boolean;
    fromBlock?: bigint;
    toBlock?: bigint;
    reset?: boolean;
    signal?: AbortSignal;
    /** Offline scanning authenticates against retained public history; spent state stays unknown. */
    offline?: boolean;
    refreshState?: boolean;
    pageSize?: number;
    onProgress?: HistoryProgressListener;
}
export async function fenceHistory(
    history: PublicHistory,
    store: WalletStore,
    scope: WalletScope,
    summary = false
): Promise<WalletState> {
    const read = () =>
        summary && store.readSummary ? store.readSummary(scope) : store.readSnapshot(scope);
    const publicState = await history.snapshot();
    const generation = publicState.generation;
    let state = await read();
    if (await recoverCompactWallet(history, store, scope, state, publicState)) state = await read();
    if (
        state.compactHistory &&
        history.source === "receipts" &&
        (!state.invalidated || state.invalidated === receiptAuditRequired)
    ) {
        // Do not rewrite the operation journal merely because the caller
        // opened a different discovery source. The audit still needs a reset.
        return { ...state, invalidated: receiptAuditRequired };
    }
    if (
        (state.publicHistoryGeneration ?? (state.observedThrough ? 1 : generation)) !==
            generation &&
        !state.invalidated
    ) {
        await store.transaction(scope, (draft) => {
            if (draft.revision !== state.revision)
                throw Error("wallet changed during public history check");
            draft.invalidated = publicHistoryChanged;
            if (draft.compactHistory && history.source === "compact") return;
            for (const record of [...Object.values(draft.notes), ...Object.values(draft.credits)])
                record.spent = "unknown";
            for (const operation of Object.values(draft.operations)) {
                if (
                    ["failed", "expired"].includes(operation.status) &&
                    !(operation.payload as { externalized?: boolean } | undefined)?.externalized
                )
                    continue;
                operation.status = "reorged";
                for (const id of operation.inputs)
                    if (!draft.reservations[id]) draft.reservations[id] = operation.id;
            }
        });
        state = await read();
    }
    if (
        state.invalidated &&
        !(state.compactHistory && history.source === "compact") &&
        store.restoreReorgedOperations &&
        state.archiveFenceGeneration !== generation
    ) {
        await store.restoreReorgedOperations(
            scope,
            publicState.reorgFrom ?? history.scope.deploymentBlock
        );
        if ((await history.snapshot()).generation !== generation)
            throw Error("public history changed during archived journal restoration; retry");
        await store.transaction(scope, (draft) => {
            draft.archiveFenceGeneration = generation;
        });
        state = await read();
    }
    return state;
}
function localReader(history: PublicHistory, reader: ChainReader, offline: boolean): ChainReader {
    return new Proxy(reader, {
        get(target, property) {
            if (property === "getBlock")
                return async (number: bigint) => {
                    const page = await history.options.store.pageAt(history.scope, number);
                    const block = page?.headers.find((h) => h.number === number);
                    if (!block) {
                        if (!offline) return target.getBlock(number);
                        throw Error("public block unavailable; synchronize the missing range");
                    }
                    return structuredClone(block);
                };
            const value = Reflect.get(target, property, target);
            return typeof value === "function" ? value.bind(target) : value;
        },
    });
}
function publicProvider(
    history: PublicHistory,
    options: WalletSessionInfrastructure,
    offline: boolean
): Pick<ProtocolDataProvider, "getMembership" | "getMemberships"> {
    if (offline)
        return {
            async getMembership() {
                throw Error("membership unavailable offline; retry online");
            },
        };
    const provider = options.protocolRpc!;
    return history.source === "compact" &&
        "compactMembershipProvider" in provider &&
        typeof provider.compactMembershipProvider === "function"
        ? provider.compactMembershipProvider()
        : provider;
}
async function validateInventoryDeployment(
    options: WalletSessionInfrastructure,
    settings: AccountScanOptions,
    block: CanonicalBlock,
    reads: Map<string, Promise<void>>
) {
    if (settings.offline || !settings.inventoryOnly) return;
    const key = `${block.number}:${block.hash}:${block.parentHash}:${block.timestamp}`;
    let pending = reads.get(key);
    if (!pending) {
        pending = options.protocol.validateDeployment(options.chainReader!, block);
        reads.set(key, pending);
    }
    await pending;
}
export async function scanAccount(
    history: PublicHistory,
    options: WalletSessionInfrastructure,
    scope: WalletScope,
    decryptor: DeliveryDecryptor,
    settings: AccountScanOptions = {},
    staged?: AcquiredHistoryPage
): Promise<RefreshResult> {
    const store = options.store;
    if (!store || !options.chainReader || !options.protocolRpc)
        throw Error("account scan requires store, Chain RPC and Protocol RPC");
    if (!settings.offline && (!staged || history.source === "receipts"))
        await reconcileCompactWallet(history, store, scope);
    let base = await fenceHistory(history, store, scope);
    const publicState = await history.snapshot();
    if (
        base.invalidated &&
        settings.offline &&
        (history.source === "compact" || base.compactHistory)
    )
        throw Error("wallet state is invalidated; synchronize online before rebuilding");
    if (base.invalidated && !settings.reset)
        throw Error("wallet state is invalidated; rebuild required");
    const pendingBranch =
        settings.offline && history.source === "compact"
            ? offlineRebuildCheckpoint(
                  base,
                  publicState,
                  history.scope.deploymentBlock,
                  !!settings.reset
              )
            : undefined;
    const automatic = settings.toBlock === undefined && settings.fromBlock === undefined;
    if (
        settings.reset &&
        settings.fromBlock !== undefined &&
        settings.fromBlock !== history.scope.deploymentBlock
    )
        throw Error("rebuild must start at protocol deployment");
    const lower = settings.fromBlock ?? history.scope.deploymentBlock;
    const size = settings.pageSize ?? 100;
    if (!Number.isInteger(size) || size < 1 || size > 256)
        throw Error("public page size must be 1..256");
    // Explicit [H + 1, H] means refresh known inputs at the chain head only.
    // No event query or discovery checkpoint is required, even if the index lags H.
    const stateOnly =
        typeof settings.toBlock === "bigint" &&
        lower === settings.toBlock + 1n &&
        !settings.reset &&
        !settings.offline &&
        settings.refreshState !== false;
    const observation =
        history.source === "compact" && !stateOnly && !settings.offline && !staged
            ? await compactHeads(
                  history.options,
                  settings.signal,
                  settings.reset ? {} : { account: base }
              )
            : undefined;
    const requested =
        settings.toBlock ??
        observation?.indexedHead.number ??
        publicState.indexedHead?.number ??
        publicState.coverage?.at(-1)?.block.number ??
        publicState.through?.number;
    if (requested === undefined) throw Error("public history has no complete checkpoint");
    let target = requested;
    if (lower < history.scope.deploymentBlock || target < history.scope.deploymentBlock)
        throw Error("account scan precedes deployment");
    if (
        history.source === "compact" &&
        (typeof lower !== "bigint" ||
            typeof target !== "bigint" ||
            (settings.toBlock !== undefined && lower > target && !stateOnly) ||
            target > BigInt(Number.MAX_SAFE_INTEGER))
    )
        throw Error("Invalid compact wallet range");
    if (observation) {
        base = await retainCompactTarget(history, store, scope, base, observation, settings.signal);
        target = compactTarget(lower, requested, observation.indexedHead.number);
    }
    const initial = firstScanRange(
        base,
        publicState,
        history.scope.deploymentBlock,
        lower,
        target,
        size,
        !!settings.reset,
        history.source === "compact",
        !settings.offline
    );
    if (initial && pendingBranch && !settings.reset) {
        // Merging an offline suffix would erase the old endpoint. Refuse the
        // merge and fence spending until an online scan checks that endpoint.
        if (!base.compactRebuildCheckpoint)
            await store.transaction(scope, (draft) => {
                if (draft.revision !== base.revision)
                    throw Error("wallet changed during offline branch check");
                draft.compactRebuildCheckpoint = { ...pendingBranch };
                delete draft.preparationSnapshot;
            });
        throw Error("Offline history continuity unavailable; canonical resync required");
    }
    const boundary =
        (!settings.reset ? base.recoveryBoundary : undefined) ?? initial?.fromBlock ?? lower;
    if (
        !initial &&
        observation &&
        target === observation.indexedHead.number &&
        observation.checkpoint?.number === target &&
        observation.generation === publicState.generation
    ) {
        if (observation.checkpoint.hash !== observation.indexedHead.hash)
            throw Error("Compact account checkpoint changed");
        const cache = history.options.store;
        const checked = await history.validateCanonical();
        await cache.noteHead(
            history.scope,
            observation.indexedHead,
            observation.knownHead,
            observation.verifiedFinalized,
            publicState.generation,
            checked.revision
        );
        if (publicState.compactTip?.number !== target)
            await cache.confirmCompactTip(
                history.scope,
                publicState.generation,
                observation.indexedHead
            );
    }
    // A state-only refresh is also used immediately before a payment. Keep it
    // and any preparation snapshots on the transaction infrastructure.
    const publisher =
        history.source === "compact" && settings.inventoryOnly && !settings.offline && !stateOnly
            ? compactPublisher(history.options)
            : undefined;
    const capture = settings.offline
        ? undefined
        : createPreparationCapture(publisher ? options.wallet : undefined);
    const local = localReader(history, options.chainReader!, !!settings.offline);
    const normalReader = publisher
        ? new Proxy(local, {
              get(target, key) {
                  if (key === "isSpent")
                      return publisher.reader.getCompactSpent.bind(publisher.reader);
                  return Reflect.get(target, key);
              },
          })
        : local;
    const reader = capture?.reader(normalReader, true, false) ?? normalReader;
    const deploymentReads = new Map<string, Promise<void>>();
    const receiving = options.wallet.getReceivingAddress();
    const active = authenticatedDecryptor(
        options.wallet.ownerAddress,
        decryptor,
        receiving.getReceivingKeys()
    );
    const viewing = {
        ...active,
        async detectCandidates(...args: Parameters<typeof active.detectCandidates>) {
            reportProgress(settings.onProgress, { phase: "detect", state: "processing", target });
            return active.detectCandidates(...args);
        },
        async decryptNote(...args: Parameters<typeof active.decryptNote>) {
            reportProgress(settings.onProgress, { phase: "decrypt", state: "processing", target });
            return active.decryptNote(...args);
        },
        async decryptCredit(...args: Parameters<typeof active.decryptCredit>) {
            reportProgress(settings.onProgress, { phase: "decrypt", state: "processing", target });
            return active.decryptCredit(...args);
        },
    };
    const memberships =
        publisher?.rpc.compactMembershipProvider() ??
        publicProvider(history, options, !!settings.offline);
    const updater = new WalletUpdater({
        history,
        protocol: options.protocol,
        scope,
        store,
        reader,
        protocolRpc: memberships,
        ...(capture ? { preparationCapture: capture } : {}),
        viewing,
        receivingKeys: receiving.getReceivingKeys(),
    });
    // Keep discovery at the indexed tip even when the independent network
    // reader is ahead. A payment's explicit state-only read still uses live state.
    const inventoryAnchor = (snapshot: Awaited<ReturnType<typeof history.snapshot>>) => {
        const indexed = snapshot.indexedHead;
        if (
            history.source === "compact" &&
            settings.inventoryOnly &&
            !stateOnly &&
            indexed &&
            indexed.number >= target &&
            indexed.number >= (base.observedThrough?.number ?? 0n) &&
            // Surviving grants may have been revoked above the discovery tip.
            !Object.keys(base.credits).length &&
            !base.compactRebuildCheckpoint &&
            !settings.reset &&
            !Object.keys(base.reservations).length &&
            !Object.values(base.operations).some((op) =>
                ["submitted", "uncertain", "reorged"].includes(op.status)
            )
        )
            return indexed;
        return snapshot.knownHead;
    };
    let notes = 0,
        credits = 0,
        first = true;
    const beforeCommit = async (block: CanonicalBlock) => {
        settings.signal?.throwIfAborted();
        await validateInventoryDeployment(options, settings, block, deploymentReads);
        if ((await history.snapshot()).generation !== publicState.generation)
            throw Error("public history generation changed during account scan");
        if (!settings.offline && (await options.chainReader!.getChainId()) !== scope.chainId)
            throw Error("account scan chain identity changed");
        if (
            !settings.offline &&
            (await options.chainReader!.getBlock(block.number)).hash !== block.hash
        ) {
            await history.validateCanonical();
            await fenceHistory(history, store, scope);
            throw Error("canonical history changed during account scan; synchronize again");
        }
        reportProgress(settings.onProgress, { phase: "commit", state: "processing", target });
    };
    for await (const { page, direction } of priorityPages(
        history,
        store,
        scope,
        {
            lower,
            target,
            size,
            ...(observation ? { observation } : {}),
            ...(settings.reset ? { reset: true } : {}),
            ...(settings.offline ? { offline: true } : {}),
            ...(settings.signal ? { signal: settings.signal } : {}),
            ...(settings.onProgress
                ? { onProgress: (p) => reportProgress(settings.onProgress, { ...p, target }) }
                : {}),
        },
        staged
    )) {
        settings.signal?.throwIfAborted();
        const batch: CandidatePage = {
            context: options.protocol.context,
            block: await reader.getBlock(target),
            transactionHashes: page.receipts.map((r) => r.transactionHash),
        };
        certifyHistoryBatch(batch, page);
        reportProgress(settings.onProgress, { phase: "validate", state: "processing", target });
        const pageSnapshot = await history.snapshot();
        const observation = inventoryAnchor(pageSnapshot) ?? batch.block;
        const result = await updater.applyUpdates(batch, {
            ...(settings.signal ? { signal: settings.signal } : {}),
            ...(settings.reset && first ? { reset: true } : {}),
            ...(pendingBranch && first ? { compactRebuildCheckpoint: pendingBranch } : {}),
            refreshState: !settings.offline && settings.refreshState !== false,
            observationBlock: settings.offline ? batch.block : observation,
            ...(history.source === "compact" && pageSnapshot.indexedHead
                ? { compactIndexedHead: pageSnapshot.indexedHead }
                : {}),
            ...(!settings.offline && pageSnapshot.verifiedFinalized
                ? { compactFinalized: pageSnapshot.verifiedFinalized }
                : {}),
            discoveryFrom: page.fromBlock,
            recoveryBoundary:
                first && (history.source === "compact" || settings.reset)
                    ? page.fromBlock
                    : boundary,
            discoveryBlock: { number: page.block.number, hash: page.block.hash },
            queueCreditReplay: direction === "backward" || !base.discoveryThrough,

            ...(settings.inventoryOnly ? { inventoryOnly: true } : {}),
            compactHistory: history.source === "compact",
            historyGeneration: publicState.generation,
            beforeCommit: () => beforeCommit(settings.offline ? batch.block : observation),
        });
        notes += result.notes;
        credits += result.credits;
        first = false;
        const state = await store.readSnapshot(scope);
        const latestPublic = await history.snapshot();
        reportProgress(settings.onProgress, {
            phase: "commit",
            state: "committed",
            target,
            direction,
            accountRanges: accountCoverage(state, history.scope.deploymentBlock),
            ...(latestPublic.through ? { publicThrough: latestPublic.through } : {}),
            ...(state.discoveryThrough ? { accountThrough: state.discoveryThrough } : {}),
        });
    }
    // The index/observation head may be newer than the readable event feed.
    // Only a contiguous committed prefix of this request is a safe resume point.
    let completed = target;
    let endHash: CanonicalBlock["hash"] | undefined;
    if (history.source === "compact" && !stateOnly) {
        if (first && initial) {
            const tip = (await history.snapshot()).compactTip;
            if (!automatic || settings.reset || !tip || base.discoveryThrough?.hash !== tip.hash)
                throw new CompactHistoryPendingError();
        }
        const current = await store.readSnapshot(scope);
        if (current.invalidated) throw Error("wallet state is invalidated; rebuild required");
        const prefix = accountCoverage(current, history.scope.deploymentBlock).find(
            (range) => range.fromBlock <= lower && range.block.number >= lower
        );
        if (!prefix) throw new CompactHistoryPendingError();
        if (prefix.block.number <= completed) {
            completed = prefix.block.number;
            endHash = prefix.block.hash;
        }
    }
    const block = await reader.getBlock(completed);
    if (block.number !== completed || (endHash !== undefined && block.hash !== endHash))
        throw Error("account scan checkpoint changed; synchronize again");
    // An already covered range or explicit state refresh still checks known inputs.
    if (first && !settings.offline && settings.refreshState !== false) {
        const latest =
            history.source === "compact" && !stateOnly
                ? inventoryAnchor(await history.snapshot())
                : undefined;
        const anchor = latest && latest.number > completed ? latest : block;
        const page = {
            fromBlock: completed,
            block,
            headers: [block],
            receipts: [],
            logs: [],
            verifiedPositions: [],
        };
        const batch: CandidatePage = {
            context: options.protocol.context,
            block,
            transactionHashes: [],
        };
        certifyHistoryBatch(batch, page);
        await updater.applyUpdates(batch, {
            ...(settings.signal ? { signal: settings.signal } : {}),
            ...(settings.inventoryOnly ? { inventoryOnly: true } : {}),
            // A no-op poll may reuse the exact same branch, never certify a gap.
            ...(history.source === "compact" &&
            settings.inventoryOnly &&
            !stateOnly &&
            base.compactHistory &&
            base.observedThrough?.hash === anchor.hash &&
            base.observedThrough.number === anchor.number
                ? { compactHistory: true }
                : {}),
            historyGeneration: publicState.generation,
            observationBlock: anchor,
            ...(observation
                ? { compactIndexedHead: observation.indexedHead }
                : history.source === "compact" && publicState.indexedHead
                  ? { compactIndexedHead: publicState.indexedHead }
                  : {}),
            ...(observation?.verifiedFinalized
                ? { compactFinalized: observation.verifiedFinalized }
                : {}),
            beforeCommit: () => beforeCommit(anchor),
        });
    }
    if (!settings.offline && lower <= completed) {
        const replay = await replayCredits(
            history,
            options,
            scope,
            decryptor,
            completed,
            settings,
            capture,
            deploymentReads
        );
        credits += replay;
    }
    if (!settings.offline && settings.refreshState !== false && !settings.inventoryOnly) {
        const current = await store.readSnapshot(scope);
        const preparationBlock =
            current.observedThrough && current.observedThrough.number > block.number
                ? await options.chainReader.getBlock(current.observedThrough.number)
                : block;
        await retainPreparationSnapshot(
            options,
            scope,
            preparationBlock,
            settings.signal,
            capture,
            preparationHistoryCapture(history),
            async () => {
                if ((await history.snapshot()).generation !== publicState.generation)
                    throw Error("public history generation changed during preparation retention");
            },
            memberships
        );
    }
    return { block, notes, credits, balances: walletBalances(await store.readSnapshot(scope)) };
}

// Credit successors can depend on older private parents; finish these transitions in chain order.
async function replayCredits(
    history: PublicHistory,
    options: WalletSessionInfrastructure,
    scope: WalletScope,
    decryptor: DeliveryDecryptor,
    target: bigint,
    settings: AccountScanOptions,
    capture?: PreparationCapture,
    deploymentReads = new Map<string, Promise<void>>()
): Promise<number> {
    const store = options.store!,
        state = await store.readSnapshot(scope);
    if (state.creditReplayFrom === undefined) return 0;
    const { generation, knownHead } = await history.snapshot();
    const requiredRange = accountCoverage(state, history.scope.deploymentBlock).at(-1)?.block;
    const required =
        state.creditReplayTarget &&
        (!requiredRange || state.creditReplayTarget.number > requiredRange.number)
            ? state.creditReplayTarget.number
            : (requiredRange?.number ?? target);
    const replayRevision = state.creditReplayRevision ?? 0;
    const start = state.creditReplayThrough
        ? state.creditReplayThrough.number + 1n
        : state.creditReplayFrom;
    if (start > target) return 0;
    const sourceReader = localReader(history, options.chainReader!, false);
    const reader = capture?.reader(sourceReader, true, false) ?? sourceReader,
        block = await reader.getBlock(target),
        observation =
            history.source === "compact" && knownHead && knownHead.number > target
                ? knownHead
                : block,
        receiving = options.wallet.getReceivingAddress();
    const updater = new WalletUpdater({
        history,
        protocol: options.protocol,
        scope,
        store,
        reader,
        protocolRpc: publicProvider(history, options, false),
        ...(capture ? { preparationCapture: capture } : {}),
        viewing: authenticatedDecryptor(
            options.wallet.ownerAddress,
            decryptor,
            receiving.getReceivingKeys()
        ),
        receivingKeys: receiving.getReceivingKeys(),
    });
    let credits = 0;
    for await (const page of history.pages(start, target, {
        pageSize: settings.pageSize ?? 100,
        ...(settings.signal ? { signal: settings.signal } : {}),
        ...(settings.onProgress
            ? {
                  onProgress: (p) =>
                      reportProgress(settings.onProgress, {
                          ...p,
                          target,
                          direction: "credit-recovery",
                      }),
              }
            : {}),
    })) {
        settings.signal?.throwIfAborted();
        // Every page was authenticated by PublicHistory. Empty Credit ranges carry no
        // private transitions: defer their cursor write until a Credit page or the end.
        // Interruption can replay this empty gap but cannot skip an uncommitted transition.
        if (
            page.block.number < target &&
            !page.logs.some((log) => log.eventName.startsWith("Credit"))
        )
            continue;
        const batch: CandidatePage = {
            context: options.protocol.context,
            block,
            transactionHashes: page.receipts.map((r) => r.transactionHash),
        };
        certifyHistoryBatch(batch, page);
        const result = await updater.applyUpdates(batch, {
            creditOnly: true,
            observationBlock: observation,
            creditReplayBlock: { number: page.block.number, hash: page.block.hash },
            creditReplayComplete: page.block.number >= required,
            creditReplayRevision: replayRevision,
            refreshState: settings.refreshState !== false,
            compactHistory: history.source === "compact",
            historyGeneration: generation,
            ...(settings.signal ? { signal: settings.signal } : {}),
            beforeCommit: async () => {
                settings.signal?.throwIfAborted();
                await validateInventoryDeployment(options, settings, observation, deploymentReads);
                if ((await history.snapshot()).generation !== generation)
                    throw Error("public history generation changed during Credit recovery");
                if ((await options.chainReader!.getChainId()) !== scope.chainId)
                    throw Error("Credit recovery chain identity changed");
                if (
                    (await options.chainReader!.getBlock(target)).hash !== block.hash ||
                    (observation.number !== target &&
                        (await options.chainReader!.getBlock(observation.number)).hash !==
                            observation.hash)
                )
                    throw Error("canonical history changed during Credit recovery");
            },
        });
        credits += result.credits;
        reportProgress(settings.onProgress, {
            phase: "commit",
            state: "committed",
            target,
            direction: "credit-recovery",
        });
    }
    return credits;
}

/** Retries retained ambiguous candidates without changing the account discovery cursor. */
export async function retryUnresolved(
    history: PublicHistory,
    options: WalletSessionInfrastructure,
    scope: WalletScope,
    decryptor: DeliveryDecryptor,
    settings: Omit<AccountScanOptions, "fromBlock" | "toBlock" | "reset"> = {}
): Promise<RefreshResult> {
    const state = await fenceHistory(history, options.store!, scope);
    if (state.invalidated) throw Error("wallet state is invalidated; rebuild required");
    const snapshot = await history.snapshot();
    const target = snapshot.indexedHead ?? snapshot.coverage?.at(-1)?.block ?? snapshot.through;
    if (!target) throw Error("public history has no indexed checkpoint");
    const reader = localReader(history, options.chainReader!, !!settings.offline);
    const deploymentReads = new Map<string, Promise<void>>();
    const receiving = options.wallet.getReceivingAddress();
    const updater = new WalletUpdater({
        history,
        protocol: options.protocol,
        scope,
        store: options.store!,
        reader,
        protocolRpc: publicProvider(history, options, !!settings.offline),
        viewing: authenticatedDecryptor(
            options.wallet.ownerAddress,
            decryptor,
            receiving.getReceivingKeys()
        ),
        receivingKeys: receiving.getReceivingKeys(),
    });
    const ranges = new Set<bigint>();
    for (const candidate of Object.values(state.unresolvedDeliveries ?? {})) {
        const reference = snapshot.pages.find(
            (p) => p.fromBlock <= candidate.blockNumber && p.block.number >= candidate.blockNumber
        );
        if (!reference)
            throw Error("unresolved candidate history unavailable; synchronize the missing range");
        ranges.add(reference.fromBlock);
    }
    let notes = 0,
        credits = 0;
    for (const from of ranges) {
        settings.signal?.throwIfAborted();
        const page = await history.options.store.pageAt(history.scope, from);
        if (!page) throw Error("unresolved candidate history unavailable");
        const batch: CandidatePage = {
            context: options.protocol.context,
            block: target,
            transactionHashes: page.receipts.map((r) => r.transactionHash),
        };
        certifyHistoryBatch(batch, { ...page, block: target });
        const result = await updater.applyUpdates(batch, {
            ...(settings.signal ? { signal: settings.signal } : {}),
            queueCreditReplay: true,
            refreshState: !settings.offline && settings.refreshState !== false,
            compactHistory: history.source === "compact",
            historyGeneration: snapshot.generation,
            beforeCommit: async () => {
                settings.signal?.throwIfAborted();
                await validateInventoryDeployment(options, settings, target, deploymentReads);
                if ((await history.snapshot()).generation !== snapshot.generation)
                    throw Error("public history generation changed during retry");
                if (
                    !settings.offline &&
                    (await options.chainReader!.getChainId()) !== scope.chainId
                )
                    throw Error("account retry chain identity changed");
                if (
                    !settings.offline &&
                    (await options.chainReader!.getBlock(target.number)).hash !== target.hash
                ) {
                    await history.validateCanonical();
                    await fenceHistory(history, options.store!, scope);
                    throw Error("canonical history changed during retry");
                }
            },
        });
        notes += result.notes;
        credits += result.credits;
        reportProgress(settings.onProgress, {
            phase: "commit",
            state: "committed",
            target: target.number,
            publicThrough: target,
            ...(state.discoveryThrough ? { accountThrough: state.discoveryThrough } : {}),
        });
    }
    if (!settings.offline)
        credits += await replayCredits(
            history,
            options,
            scope,
            decryptor,
            target.number,
            settings,
            undefined,
            deploymentReads
        );
    return {
        block: target,
        notes,
        credits,
        balances: walletBalances(await options.store!.readSnapshot(scope)),
    };
}
