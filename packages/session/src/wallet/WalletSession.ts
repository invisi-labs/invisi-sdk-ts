import { readHistoryState, readSpendHistory, repairSpends } from "../history/spend-history";
import { projectSpends, spentInputs } from "../history/spends";
import { generateCreditGrantId, normalizeCreditGrantId } from "@invisi-labs/primitives";
import { previewFee } from "./fee-preview";
export type { FeePreview } from "./fee-preview";
import { importSessionNotes } from "./collection";
import type { NoteInput } from "@invisi-labs/sdk";
import { scanStatus, fundsStatus } from "../sync/status";
import { PublicHistory, historyScope, type PublicSyncOptions } from "../public-history/history";
import { PublicHistoryStore, publicScopeKey, publicRewinds } from "../public-history/store";
import { MemoryAtomicRecords } from "../storage/store";
import { withObservedWrites } from "../storage/write-observation";
import {
    scanAccount,
    retryUnresolved,
    fenceHistory,
    type AccountScanOptions,
} from "../public-history/scan";
import type { DeliveryDecryptor } from "@invisi-labs/primitives";
import { Wallet } from "@invisi-labs/primitives";
import { prepareWalletRefresh } from "../sync/WalletRefresh";
import type { Hex } from "@invisi-labs/protocol/contracts";
import {
    PreparationReads,
    MissingPreparationSnapshotData,
    preparationDeployment,
    snapshotInfrastructure,
    type PreparationSnapshot,
    configureTransactionInfrastructure,
    prepareWithErrors,
    validateTransactionInfrastructure,
} from "@invisi-labs/sdk/session-support";
import { getAddress, getBigInt, type TransactionRequest, type TransactionResponse } from "ethers";
import { walletHistory, type HistoryOptions } from "../history/history";

import { MissingCapabilityError } from "@invisi-labs/primitives";
import type { Protocol } from "@invisi-labs/rpc";
import type { TransactionCall } from "@invisi-labs/protocol";
import { TransactionPreparation } from "@invisi-labs/sdk/session-support";
import { Operation } from "../operations/Operation";
import {
    checkSubmissionBranch,
    submissionCheckpoint,
    SubmissionBranchChanged,
} from "../operations/submission-branch";
import type {
    RevokeCreditPreparation,
    CreateCreditPreparation,
    DrawCreditPreparation,
    OperationPlan,
    OperationRuntime,
    SavedOperation,
    ShieldPreparation,
    UpdateCreditPreparation,
    TransferPreparation,
    WalletSessionInfrastructure,
    WalletSessionOptions,
} from "../operations/operation-types";
import { walletBalance, walletRequiresResync, type WalletScope } from "../storage/state";
import { scopeKey } from "../storage/store";
import { type RefreshOptions } from "../sync/refresh";

const sharedHistory = new WeakMap<object, Map<string, PublicHistory>>();

/** Native ethers transaction options; the exported business call and session chain remain fixed. */
export type SessionTransactionOptions = Omit<
    TransactionRequest,
    "to" | "from" | "data" | "value" | "chainId"
>;

/** Wallet state and operations, with infrastructure and permissions explicitly injected. */
export class WalletSession {
    readonly #options: WalletSessionInfrastructure;
    readonly #previewStore: WalletSessionInfrastructure["store"];
    readonly #listeners = new Set<() => void>();
    readonly #sending = new Set<string>();
    #refreshQueue: Promise<unknown> = Promise.resolve();
    #scanQueue: Promise<unknown> = Promise.resolve();
    #history: PublicHistory | undefined;
    readonly scope: WalletScope;
    readonly protocol: Protocol;

    static async connect(options: WalletSessionOptions): Promise<WalletSession> {
        const session = new WalletSession(options);
        await session.ready();
        return session;
    }

    #validation: Promise<void> | undefined;

    private ready(): Promise<void> {
        if (!this.#validation) {
            this.#validation = this.validateInfrastructure().catch((error) => {
                this.#validation = undefined;
                throw error;
            });
        }
        return this.#validation;
    }

    private async cachedPreparation(): Promise<PreparationSnapshot | undefined> {
        const store = this.#options.store;
        if (!store || !this.#history) return undefined;
        const state = await fenceHistory(this.publicHistory, store, this.scope, true);
        if (walletRequiresResync(state)) return undefined;
        const snapshot = state.preparationSnapshot;
        if (!snapshot) return undefined;
        if (
            snapshot.version !== 1 ||
            snapshot.deployment !== preparationDeployment(this.protocol.deployment)
        )
            throw Error("preparation snapshot deployment mismatch; refresh online");
        if (
            snapshot.generation !== state.publicHistoryGeneration ||
            snapshot.observation?.number !== state.observedThrough?.number ||
            snapshot.observation?.hash !== state.observedThrough?.hash
        )
            return undefined;
        return snapshot;
    }
    private async validateInfrastructure() {
        const snapshot = await this.cachedPreparation();
        if (snapshot) {
            await this.protocol.validateDeployment(
                snapshotInfrastructure(snapshot, this.#options.chainReader!).reader
            );
        } else await validateTransactionInfrastructure(this.#options);
    }

    constructor(configuration: WalletSessionOptions) {
        const allowed = [
            "invisi",
            "wallet",
            "protocol",
            "namespace",
            "store",
            "signer",
            "fundingSigner",
            "coinSelector",
            "publicHistory",
        ];
        for (const key of Object.keys(configuration)) {
            if (!allowed.includes(key))
                throw new TypeError(
                    `Unknown session option: ${key}; configure infrastructure on Invisi`
                );
        }
        if (!(configuration.wallet instanceof Wallet))
            throw new TypeError("public Wallet required");
        const { invisi, publicHistory, ...local } = configuration;
        const options: WalletSessionInfrastructure = configureTransactionInfrastructure({
            ...invisi.getInfrastructure(),
            ...local,
        });
        let history = publicHistory;
        const key = publicScopeKey(historyScope(options.protocol));
        if (
            history &&
            history.key !== publicScopeKey(historyScope(options.protocol, history.source))
        )
            throw Error("public history deployment mismatch");
        if (!history && options.chainReader && options.protocolRpc) {
            let deployments = sharedHistory.get(invisi);
            if (!deployments) {
                deployments = new Map();
                sharedHistory.set(invisi, deployments);
            }
            history = deployments.get(key);
            if (!history) {
                history = new PublicHistory({
                    store: new PublicHistoryStore(new MemoryAtomicRecords(), { persistent: false }),
                    protocol: options.protocol,
                    reader: options.chainReader,
                    protocolRpc: options.protocolRpc,
                });
                deployments.set(key, history);
            }
        }
        this.#history = history;
        this.#previewStore = options.store;
        const store = options.store && withObservedWrites(options.store, scopeKey);
        this.#options = {
            ...options,
            ...(store
                ? {
                      store: {
                          persistent: store.persistent,
                          ...(store.observeWrites
                              ? { observeWrites: store.observeWrites.bind(store) }
                              : {}),
                          readSnapshot: (scope) =>
                              history
                                  ? fenceHistory(history, store, scope)
                                  : store.readSnapshot(scope),
                          ...(store.restoreReorgedOperations
                              ? {
                                    restoreReorgedOperations: (
                                        scope: WalletScope,
                                        from: bigint,
                                        generation?: number
                                    ) => store.restoreReorgedOperations!(scope, from, generation),
                                }
                              : {}),
                          ...(store.readSummary
                              ? {
                                    readSummary: (scope: WalletScope) =>
                                        history
                                            ? fenceHistory(history, store, scope, true)
                                            : store.readSummary!(scope),
                                }
                              : {}),
                          ...(store.readRecords
                              ? {
                                    readRecords: (
                                        scope: WalletScope,
                                        query: import("../storage/record-wallet").WalletRecordQuery
                                    ) => store.readRecords!(scope, query),
                                }
                              : {}),
                          transaction: async (scope, action) => {
                              const result = await store.transaction(scope, action);
                              if (scopeKey(scope) === scopeKey(this.scope)) {
                                  for (const listener of [...this.#listeners]) {
                                      try {
                                          listener();
                                      } catch {
                                          // UI observers must not turn a committed write into a failure.
                                      }
                                  }
                              }
                              return result;
                          },
                      },
                  }
                : {}),
        };
        this.protocol = options.protocol;
        this.scope = Object.freeze({
            namespace: options.namespace ?? "default",
            ...options.protocol.context,
            ownerAddress: options.wallet.ownerAddress,
        });
        scopeKey(this.scope);
        Object.freeze(this);
    }

    async sendTransaction(
        call: TransactionCall,
        options?: SessionTransactionOptions
    ): Promise<TransactionResponse>;
    async sendTransaction(
        operation: Operation,
        options?: SessionTransactionOptions
    ): Promise<TransactionResponse>;
    /** Delegate sending to ethers; managed operations additionally retain the resulting hash. */
    async sendTransaction(
        input: TransactionCall | Operation,
        options: SessionTransactionOptions = {}
    ): Promise<TransactionResponse> {
        const signer = this.#options.signer;
        if (!signer) throw new MissingCapabilityError("ethers signer");
        const overrides = { ...options };
        // A supplied budget prevents ethers from implicitly simulating the transaction.
        if (overrides.gasLimit == null || getBigInt(overrides.gasLimit, "gasLimit") <= 0n)
            throw new Error("transaction gas limit must be supplied by the caller");
        const operation = input instanceof Operation ? input : undefined;
        if (operation && this.#sending.has(operation.id))
            throw new Error("operation is already being sent by this session");
        if (operation) this.#sending.add(operation.id);
        // Copy plain calldata before the first asynchronous provider check.
        const plain = operation ? undefined : { ...(input as TransactionCall) };
        try {
            await this.ready();
            if (!signer.provider) throw new MissingCapabilityError("connected ethers signer");
            if ((await signer.provider.getNetwork()).chainId !== this.protocol.context.chainId) {
                throw new Error("signer-provider session chain mismatch");
            }
            const send = (call: TransactionCall) =>
                signer.sendTransaction({
                    ...overrides,
                    to: call.to,
                    data: call.data,
                    value: call.value,
                    chainId: this.protocol.context.chainId,
                });
            if (!operation) return await send(plain!);
            const store = this.#options.store;
            if (!store) throw new MissingCapabilityError("wallet store");
            const initial = await store.readSnapshot(this.scope);
            const original = initial.operations[operation.id];
            if (!original) throw Error("operation does not belong to this wallet session");
            const saved = original.payload as SavedOperation;
            if (
                original.status !== "ready" ||
                original.transactionHash ||
                saved.broadcasterAttempted
            )
                throw Error("operation is not ready; reconcile the original payment");
            await operation.validateSubmission();
            const call = await operation.exportTransaction();
            const runtime = this.runtime(saved.plan.context.tokenAddress);
            // The export owns exactly one journal write. Claim the signer handoff
            // before it can race another session or lose a provider response.
            const revision = await store.transaction(this.scope, (state) => {
                const record = state.operations[operation.id];
                const active = record?.payload as SavedOperation | undefined;
                if (
                    state.revision !== initial.revision + 1 ||
                    walletRequiresResync(state) ||
                    record?.status !== "ready" ||
                    record.transactionHash ||
                    !active?.externalized ||
                    active.generation !== saved.generation ||
                    active.broadcasterAttempted ||
                    active.call?.data !== call.data ||
                    active.call.to !== call.to ||
                    active.call.value !== call.value ||
                    record.inputs.some((key) => state.reservations[key] !== operation.id)
                )
                    throw Error("wallet changed during signer handoff");
                const checkpoint = submissionCheckpoint(runtime, state, active);
                if (checkpoint) record.submissionCheckpoint ??= checkpoint;
                record.status = "uncertain";
                return state.revision + 1;
            });
            let writes: ReturnType<NonNullable<typeof store.observeWrites>> | undefined;
            const history = this.#history;
            let rewinds: ReturnType<NonNullable<typeof store.observeWrites>> | undefined;
            try {
                writes = store.observeWrites?.(this.scope);
                if (history)
                    rewinds = publicRewinds(history.options.store).observeWrites(history.scope);
                const state = await store.readSnapshot(this.scope);
                const record = state.operations[operation.id];
                if (
                    state.revision !== revision ||
                    walletRequiresResync(state) ||
                    record?.status !== "uncertain" ||
                    record.transactionHash ||
                    record.inputs.some((key) => state.reservations[key] !== operation.id)
                )
                    throw Error("wallet changed during signer handoff");
                await checkSubmissionBranch(runtime, state, record, saved, true);
                if ((await signer.provider.getNetwork()).chainId !== this.protocol.context.chainId)
                    throw Error("signer-provider session chain mismatch");
                rewinds?.assertCurrent();
                writes?.assertCurrent();
            } catch (error) {
                // No signer has received the call. Undo only this worker's
                // claim, keeping a changed branch reserved for reconciliation.
                await store.transaction(this.scope, (state) => {
                    const record = state.operations[operation.id];
                    const current = record?.payload as SavedOperation | undefined;
                    if (
                        record?.status !== "uncertain" ||
                        record.transactionHash ||
                        !current?.externalized ||
                        current.generation !== saved.generation ||
                        current.claim ||
                        current.broadcasterAttempted ||
                        record.inputs.some((key) => state.reservations[key] !== operation.id)
                    )
                        return;
                    if (walletRequiresResync(state) || error instanceof SubmissionBranchChanged) {
                        record.status = "reorged";
                        return;
                    }
                    record.status = "ready";
                    if (saved.externalized === undefined) delete current.externalized;
                    else current.externalized = saved.externalized;
                    if (!original.submissionCheckpoint) delete record.submissionCheckpoint;
                });
                throw error;
            } finally {
                rewinds?.close();
                writes?.close();
            }
            // A synchronous signer error can also conceal a broadcast. Never
            // undo the claim once control passes to the injected signer.
            const transaction = await send(call);
            try {
                await operation.trackTransaction(transaction.hash);
            } catch (cause) {
                throw new Error(
                    `Transaction ${transaction.hash} was sent but its operation association could not be saved; resume and reconcile this hash`,
                    { cause }
                );
            }
            return transaction;
        } finally {
            if (operation) this.#sending.delete(operation.id);
        }
    }

    private runtime(tokenAddress: `0x${string}`, creditRevocation = false): OperationRuntime {
        const options = this.#options;
        if (!options.store) {
            throw new MissingCapabilityError("wallet store");
        }
        if (!options.chainReader) {
            throw new MissingCapabilityError("chain reader");
        }
        return {
            options: {
                ...options,
                ...(this.#history ? { publicHistory: this.#history } : {}),
                protocol: creditRevocation
                    ? options.protocol.forCreditRevocation(tokenAddress)
                    : options.protocol.forToken(tokenAddress),
            },
            scope: this.scope,
            store: options.store,
            reader: options.chainReader,
            preparationReads: new PreparationReads(options.chainReader, options.protocolRpc),
        };
    }

    /** Local session commits only. Host applications own cross-tab/store subscriptions. */
    subscribe(listener: () => void): () => void {
        this.#listeners.add(listener);
        return () => {
            this.#listeners.delete(listener);
        };
    }

    /** Full detached history; prefer getHistoryPage for bounded UI reads. */
    async getHistory(options: HistoryOptions = {}) {
        await this.ready();
        const tokenAddress = options.tokenAddress
            ? (getAddress(options.tokenAddress) as Hex)
            : undefined;
        const store = this.#options.store;
        if (!store) throw new MissingCapabilityError("wallet store");
        const { state } = await readHistoryState(store, this.scope, false);
        const history = walletHistory(state, tokenAddress ? { tokenAddress } : {});
        return Object.assign(history, projectSpends(state, await spentInputs(state), tokenAddress));
    }

    /** Display-only projection from current notes, including the private archive. */
    async getRecoveredSpends(options: HistoryOptions = {}) {
        const store = this.#options.store;
        if (!store) throw new MissingCapabilityError("wallet store");
        const token = options.tokenAddress ? (getAddress(options.tokenAddress) as Hex) : undefined;
        return (await readSpendHistory(store, this.scope, token)).history;
    }

    /** Repair one compact page. Pass the returned height to resume until undefined. */
    recoverSpendHistory(options: { fromBlock?: bigint; signal?: AbortSignal } = {}) {
        const request = { ...options };
        return this.queueScan(async () => {
            const store = this.#options.store;
            if (!store) throw new MissingCapabilityError("wallet store");
            if (!this.#history) return;
            return repairSpends(store, this.scope, this.#history, request);
        });
    }

    async getHistoryPage(options: {
        direction: "incoming" | "outgoing";
        limit?: number;
        cursor?: string;
        tokenAddress?: Hex;
    }) {
        const store = this.#options.store;
        if (!store?.readRecords || !store.readSummary)
            throw new MissingCapabilityError("paged wallet store");
        const summary = await store.readSummary(this.scope);
        const page = await store.readRecords(this.scope, {
            kind: options.direction === "incoming" ? "notes" : "operations",
            ...(options.limit !== undefined ? { limit: options.limit } : {}),
            ...(options.cursor ? { cursor: options.cursor } : {}),
        });
        if (page.revision !== summary.revision)
            throw Error("wallet history changed; restart pagination");
        const projection = { ...summary, notes: {}, credits: {}, operations: {}, reservations: {} };
        const items: {
            entry:
                | import("../history/history").IncomingHistoryEntry
                | import("../history/history").OutgoingHistoryEntry;
            archived: boolean;
            canonical: "current" | "unknown";
        }[] = [];
        for (const item of page.items) {
            if (options.direction === "incoming")
                projection.notes = {
                    [item.id]: item.value as import("../storage/state").StoredNote,
                };
            else
                projection.operations = {
                    [item.id]: item.value as import("../storage/state").OperationRecord,
                };
            const view = walletHistory(
                projection,
                options.tokenAddress
                    ? { tokenAddress: getAddress(options.tokenAddress) as Hex }
                    : {}
            );
            const entry = options.direction === "incoming" ? view.incoming[0] : view.outgoing[0];
            if (entry)
                items.push({
                    entry,
                    archived: item.archived,
                    canonical: walletRequiresResync(summary) ? "unknown" : item.canonical,
                });
        }
        return {
            revision: page.revision,
            checkedThrough: summary.discoveryThrough ?? null,
            invalidated: walletRequiresResync(summary),
            items,
            ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
        };
    }

    async balance(tokenAddress: `0x${string}`) {
        await this.ready();
        const store = this.#options.store;
        if (!store) {
            throw new MissingCapabilityError("wallet store");
        }
        return walletBalance(await store.readSnapshot(this.scope), getAddress(tokenAddress) as Hex);
    }

    /** Stage indexed pages; inject App decryption to validate and atomically commit state. */
    async refresh(
        options: RefreshOptions & {
            /** Keep discovery and spent checks, but defer payment material to online preparation. */
            inventoryOnly?: boolean;
        } = {}
    ) {
        const request = { ...options };
        await this.ready();
        const provider = this.#options.protocolRpc;
        const reader = this.#options.chainReader;
        if (!reader) throw new MissingCapabilityError("chain reader");
        if (!provider) throw new MissingCapabilityError("Protocol RPC");
        if (!this.#options.store) throw new MissingCapabilityError("wallet store");
        const task = this.#refreshQueue.then(() =>
            prepareWalletRefresh(this.#options, this.scope, request, this.publicHistory)
        );
        this.#refreshQueue = task.catch(() => {});
        const pending = await task;
        return {
            block: pending.block,
            decrypt: (decryptor: DeliveryDecryptor) =>
                this.queueScan(() => pending.decrypt(decryptor)),
        };
    }

    get publicHistory(): PublicHistory {
        if (!this.#history) throw new MissingCapabilityError("public history infrastructure");
        return this.#history;
    }
    synchronizeHistory(options: PublicSyncOptions = {}) {
        return this.publicHistory.synchronize(options);
    }
    private queueScan<T>(action: () => Promise<T>): Promise<T> {
        const result = this.#scanQueue.then(action);
        this.#scanQueue = result.catch(() => {});
        return result;
    }
    scanHistory(decryptor: DeliveryDecryptor, options: AccountScanOptions = {}) {
        // The caller may reuse the options object while this job is waiting or in progress.
        const request = { ...options };
        return this.queueScan(() =>
            scanAccount(this.publicHistory, this.#options, this.scope, decryptor, request)
        );
    }
    async getScanStatus() {
        if (!this.#options.store) throw new MissingCapabilityError("wallet store");
        const store = this.#options.store;
        const state = await (store.readSummary
            ? store.readSummary(this.scope)
            : store.readSnapshot(this.scope));
        const publicState = await this.publicHistory.snapshot();
        return scanStatus(state, publicState, this.publicHistory.scope);
    }
    async getFundsStatus(tokenAddress: Hex) {
        const store = this.#options.store;
        if (!store) throw new MissingCapabilityError("wallet store");
        const state = await store.readSnapshot(this.scope),
            history = await this.publicHistory.snapshot();
        return fundsStatus(
            state,
            getAddress(tokenAddress) as Hex,
            history.knownHead ?? history.indexedHead ?? history.coverage?.at(-1)?.block,
            this.publicHistory.scope.compact ? history.generation : undefined
        );
    }
    retryUnresolved(
        decryptor: DeliveryDecryptor,
        options: Omit<AccountScanOptions, "fromBlock" | "toBlock" | "reset"> = {}
    ) {
        const request = { ...options };
        return this.queueScan(() =>
            retryUnresolved(this.publicHistory, this.#options, this.scope, decryptor, request)
        );
    }
    async refreshState(
        options: {
            /** Refresh inventory without retaining transaction preparation materials. */
            inventoryOnly?: boolean;
            signal?: AbortSignal;
            onProgress?: import("../public-history/history").HistoryProgressListener;
        } = {}
    ) {
        if (!this.#options.store) throw new MissingCapabilityError("wallet store");
        const { inventoryOnly, signal, onProgress } = options;
        const publicState = await this.publicHistory.snapshot();
        const target =
            publicState.knownHead ??
            publicState.indexedHead ??
            publicState.coverage?.at(-1)?.block ??
            publicState.through;
        if (!target) throw Error("synchronize public history before refreshing known state");
        const result = await this.scanHistory(
            {
                async decryptNote() {
                    throw Error("state refresh must not decrypt");
                },
                async decryptCredit() {
                    throw Error("state refresh must not decrypt");
                },
            },
            {
                ...(inventoryOnly ? { inventoryOnly } : {}),
                ...(signal ? { signal } : {}),
                ...(onProgress ? { onProgress } : {}),
                fromBlock: target.number + 1n,
                toBlock: target.number,
            }
        );
        const state = await this.#options.store!.readSnapshot(this.scope);
        for (const record of Object.values(state.operations)) {
            signal?.throwIfAborted();
            if (
                record.payload &&
                record.transactionHash &&
                ["submitted", "uncertain", "reorged"].includes(record.status)
            )
                await (await this.resume(record.id)).reconcile(signal ? { signal } : {});
        }
        return result;
    }

    /** Quote only. Never creates a reservation, a journal entry or a signing handle. */
    async previewTransferFee(options: TransferPreparation) {
        return prepareWithErrors("previewTransferFee", () =>
            previewFee(this.runtime(options.tokenAddress), this.#previewStore!, this.#history, {
                kind: "transfer",
                options: structuredClone(options),
            })
        );
    }

    /** Quote only. Actual shield preparation selects its own funding nonce. */
    async previewShieldFee(options: ShieldPreparation) {
        return prepareWithErrors("previewShieldFee", () =>
            previewFee(this.runtime(options.tokenAddress), this.#previewStore!, this.#history, {
                kind: "shield",
                options: structuredClone(options),
            })
        );
    }

    private preparation(runtime: OperationRuntime, snapshot?: PreparationSnapshot) {
        const cached = snapshot
            ? snapshotInfrastructure(snapshot, runtime.reader, runtime.options.protocolRpc)
            : undefined;
        if (cached) {
            runtime = {
                ...runtime,
                preparationReads: new PreparationReads(cached.reader, cached.rpc, runtime.reader),
            };
        }
        return new TransactionPreparation({
            options: runtime.options,
            scope: runtime.scope,
            reader: runtime.reader,
            preparationReads: runtime.preparationReads!,
            ...(cached ? { preparationTime: BigInt(Math.floor(Date.now() / 1000)) } : {}),
            ...(runtime.store.readSummary
                ? { readSummary: () => runtime.store.readSummary!(runtime.scope) }
                : {}),
            readInventory: () => runtime.store.readSnapshot(runtime.scope),
            complete: (plan) =>
                Operation.prepare(runtime, {
                    ...plan,
                    ...(cached ? { submissionValidation: "required" as const } : {}),
                }),
        });
    }
    async #prepareUsingSnapshot<
        T extends { tokenAddress: Hex; funding?: ShieldPreparation["funding"] },
    >(
        options: T,
        work: (preparation: TransactionPreparation<Operation>, request: T) => Promise<Operation>,
        creditRevocation = false
    ): Promise<Operation> {
        const request = structuredClone(options);
        const runtime = this.runtime(request.tokenAddress, creditRevocation);
        const snapshot = await this.cachedPreparation();
        const funding = request.funding;
        if (
            snapshot &&
            funding &&
            funding.authorization !== "caller" &&
            funding.sigNonce === undefined
        ) {
            // Select mutable authority once, independently of the synchronized business facts.
            // A snapshot miss below must retry with the same selected terms.
            const { reader } = runtime;
            const { context } = runtime.options.protocol;
            const payer = getAddress(funding.payer) as Hex;
            if (reader.getFundingNonceForAuthorization) {
                funding.sigNonce = await reader.getFundingNonceForAuthorization(context, payer);
            } else {
                if ((await reader.getChainId()) !== context.chainId)
                    throw Error("funding nonce chain mismatch");
                const block = await reader.getBlock(await reader.getLatestBlockNumber());
                funding.sigNonce = await reader.getFundingNonce(context, payer, block);
                if ((await reader.getBlock(block.number)).hash !== block.hash)
                    throw Error("canonical block changed while selecting funding nonce");
            }
        }
        try {
            return await work(this.preparation(runtime, snapshot), request);
        } catch (error) {
            let cause: unknown = error;
            for (let depth = 0; depth < 8 && cause instanceof Error; depth++, cause = cause.cause) {
                if (snapshot && cause instanceof MissingPreparationSnapshotData)
                    return work(this.preparation(runtime), request);
            }
            throw error;
        }
    }
    /** Import known openings without claiming account discovery coverage. */
    async importNotes(inputs: readonly NoteInput[]): Promise<void> {
        const copied = structuredClone(inputs);
        return this.queueScan(async () => {
            await this.ready();
            if (!this.#options.store || !this.#options.chainReader || !this.#options.protocolRpc)
                throw new MissingCapabilityError("note import infrastructure");
            await importSessionNotes(
                this.#options,
                this.scope,
                copied,
                async () => (await this.publicHistory.snapshot()).generation
            );
        });
    }
    /** Freeze exactly the selected available notes into a full withdrawal. */
    async prepareCollection(options: CollectionPreparation): Promise<Operation> {
        return prepareWithErrors("prepareCollection", async () => {
            const request = structuredClone(options);
            if (BigInt(getAddress(request.recipient)) === 0n || request.commitments.length === 0)
                throw Error("collection requires a recipient and selected notes");
            if (!this.#options.store) throw new MissingCapabilityError("wallet store");
            const state = await this.#options.store.readSnapshot(this.scope),
                seen = new Set<string>();
            let amount = 0n;
            for (const key of request.commitments) {
                const record = state.notes[key];
                if (
                    seen.has(key) ||
                    !record ||
                    record.spent !== "unspent" ||
                    state.reservations[key] ||
                    record.note.tokenAddress !== BigInt(getAddress(request.tokenAddress))
                )
                    throw Error("collection note unavailable or duplicate");
                seen.add(key);
                amount += record.note.amount;
            }
            return this.prepareTransfer({
                tokenAddress: request.tokenAddress,
                commitments: request.commitments,
                outputs: [],
                withdrawal: { to: request.recipient, amount },
                ...(request.deadline === undefined ? {} : { deadline: request.deadline }),
            });
        });
    }
    async prepareTransfer(options: TransferPreparation): Promise<Operation> {
        return prepareWithErrors("prepareTransfer", async () => {
            await this.ready();
            return this.#prepareUsingSnapshot(options, (preparation, request) =>
                preparation.prepareTransfer(request)
            );
        });
    }
    async prepareShield(options: ShieldPreparation): Promise<Operation> {
        return prepareWithErrors("prepareShield", async () => {
            await this.ready();
            return this.#prepareUsingSnapshot(options, (preparation, request) =>
                preparation.prepareShield(request)
            );
        });
    }
    async prepareCreateCredit(options: CreateCreditPreparation): Promise<Operation> {
        return prepareWithErrors("prepareCreateCredit", async () => {
            const copied = {
                ...structuredClone(options),
                grantId: normalizeCreditGrantId(options.grantId ?? generateCreditGrantId()),
            };
            await this.ready();
            return this.#prepareUsingSnapshot(copied, (preparation, request) =>
                preparation.prepareCreateCredit(request)
            );
        });
    }
    async prepareDrawCredit(options: DrawCreditPreparation): Promise<Operation> {
        return prepareWithErrors("prepareDrawCredit", async () => {
            await this.ready();
            return this.#prepareUsingSnapshot(options, (preparation, request) =>
                preparation.prepareDrawCredit(request)
            );
        });
    }
    async prepareUpdateCredit(options: UpdateCreditPreparation): Promise<Operation> {
        return prepareWithErrors("prepareUpdateCredit", async () => {
            await this.ready();
            return this.#prepareUsingSnapshot(options, (preparation, request) =>
                preparation.prepareUpdateCredit(request)
            );
        });
    }
    async prepareRevokeCredit(options: RevokeCreditPreparation): Promise<Operation> {
        return prepareWithErrors("prepareRevokeCredit", async () => {
            await this.ready();
            return this.#prepareUsingSnapshot(
                options,
                (preparation, request) => preparation.prepareRevokeCredit(request),
                true
            );
        });
    }
    async resume(operationId: string): Promise<Operation> {
        await this.ready();
        await this.ready();
        const store = this.#options.store;
        if (!store) throw new MissingCapabilityError("wallet store");
        const state = await store.readSnapshot(this.scope);
        const saved = state.operations[operationId]?.payload as
            { plan?: OperationPlan } | undefined;
        if (!saved?.plan) throw new Error("operation not found");
        return Operation.resume(
            this.runtime(saved.plan.context.tokenAddress, saved.plan.kind === "revoke-credit"),
            operationId
        );
    }

    toJSON() {
        return { walletSession: true, ownerAddress: this.scope.ownerAddress };
    }

    [Symbol.for("nodejs.util.inspect.custom")]() {
        return this.toJSON();
    }
}

export interface CollectionPreparation {
    tokenAddress: Hex;
    recipient: Hex;
    commitments: readonly Hex[];
    deadline?: bigint;
}
