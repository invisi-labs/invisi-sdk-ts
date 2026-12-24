import { WalletWriteObservation } from "./write-observation";
import { DecodedRecordCache } from "./decoded-cache";
import { RecordWalletPersistence, type WalletRecordQuery } from "./record-wallet";
import { FIELD_MODULUS, normalizeCreditDeliveryState } from "@invisi-labs/primitives";
import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils";
import {
    creditReservationKey,
    isFrozenSubmission,
    type WalletScope,
    type WalletState,
    type WalletStore,
} from "./state";
export function scopeKey(scope: WalletScope): string {
    if (
        typeof scope.namespace !== "string" ||
        !scope.namespace.length ||
        scope.namespace.length > 256
    )
        throw new Error("invalid wallet namespace");
    if (typeof scope.chainId !== "bigint" || scope.chainId < 0n || scope.chainId >= 1n << 64n)
        throw new Error("invalid scope chain");
    for (const address of [scope.protocolAddress])
        if (!/^0x[0-9a-fA-F]{40}$/.test(address) || BigInt(address) === 0n)
            throw new Error("invalid scope deployment");
    if (
        !/^0x[0-9a-fA-F]{40}$/.test(scope.ownerAddress) ||
        BigInt(scope.ownerAddress) <= 0n ||
        BigInt(scope.ownerAddress) >= 1n << 160n
    )
        throw new Error("invalid scope wallet");
    return bytesToHex(
        sha256(
            utf8ToBytes(
                "Invisi.WalletScope.v1:" +
                    JSON.stringify([
                        scope.namespace,
                        scope.chainId.toString(),
                        scope.protocolAddress.toLowerCase(),
                        scope.ownerAddress.toLowerCase(),
                    ])
            )
        )
    );
}
export function initialState(scope: WalletScope): WalletState {
    scopeKey(scope);
    return {
        schemaVersion: 2,
        scope: { ...scope },
        revision: 0,
        notes: {},
        credits: {},
        reservations: {},
        operations: {},
    };
}
export function validateState(state: WalletState, scope: WalletScope, revision: number): void {
    if (
        !state ||
        state.schemaVersion !== 2 ||
        scopeKey(state.scope) !== scopeKey(scope) ||
        state.revision !== revision
    )
        throw new Error("wallet state scope/schema/revision mismatch");
    if (!Number.isSafeInteger(revision) || revision < 0)
        throw new Error("invalid wallet state revision");
    for (const field of [state.notes, state.credits, state.reservations, state.operations])
        if (!field || typeof field !== "object" || Array.isArray(field))
            throw new Error("invalid wallet state records");
    if (
        state.publicHistoryGeneration !== undefined &&
        (!Number.isSafeInteger(state.publicHistoryGeneration) || state.publicHistoryGeneration < 1)
    )
        throw new Error("invalid public history generation");
    if (
        state.compactAuditAt !== undefined &&
        (typeof state.compactAuditAt !== "bigint" || state.compactAuditAt < 0n)
    )
        throw Error("invalid compact audit time");
    if (state.compactHistory !== undefined && state.compactHistory !== true)
        throw Error("invalid compact history marker");
    for (const point of [
        state.compactFinalized,
        state.compactIndexedHead,
        state.compactRebuildCheckpoint,
    ])
        if (
            point !== undefined &&
            (typeof point?.number !== "bigint" ||
                point.number < 0n ||
                !/^0x[0-9a-fA-F]{64}$/.test(point.hash))
        )
            throw Error("invalid compact wallet checkpoint");
    if (state.discoveryRanges) {
        if (!Array.isArray(state.discoveryRanges) || state.discoveryRanges.length > 4096)
            throw Error("invalid account scan coverage");
        let previous = -1n;
        for (const range of state.discoveryRanges) {
            if (
                typeof range.fromBlock !== "bigint" ||
                range.fromBlock < 0n ||
                range.fromBlock <= previous ||
                typeof range.block.number !== "bigint" ||
                range.block.number < range.fromBlock ||
                !/^0x[0-9a-fA-F]{64}$/.test(range.block.hash)
            )
                throw Error("invalid account scan coverage");
            previous = range.block.number;
        }
    }
    if (
        state.unresolvedDeliveryCount !== undefined &&
        (!Number.isSafeInteger(state.unresolvedDeliveryCount) || state.unresolvedDeliveryCount < 0)
    )
        throw Error("invalid unresolved delivery count");
    if (state.unresolvedDeliveries !== undefined) {
        if (
            !state.unresolvedDeliveries ||
            typeof state.unresolvedDeliveries !== "object" ||
            Array.isArray(state.unresolvedDeliveries)
        )
            throw new Error("invalid unresolved deliveries");
        for (const candidate of Object.values(state.unresolvedDeliveries)) {
            if (
                typeof candidate.blockNumber !== "bigint" ||
                candidate.blockNumber < 0n ||
                !["funds", "owner", "spender"].includes(candidate.role) ||
                !/^0x[0-9a-fA-F]{64}$/.test(candidate.commitment) ||
                !/^0x[0-9a-fA-F]{64}$/.test(candidate.transactionHash)
            )
                throw new Error("invalid unresolved delivery context");
        }
    }
    for (const record of Object.values(state.notes)) {
        if (
            typeof record.note.tokenAddress !== "bigint" ||
            record.note.tokenAddress <= 0n ||
            record.note.tokenAddress >= 1n << 160n ||
            record.note.chainId !== scope.chainId ||
            record.note.protocolAddress !== BigInt(scope.protocolAddress) ||
            record.note.ownerAddress.toLowerCase() !== scope.ownerAddress.toLowerCase() ||
            typeof record.note.amount !== "bigint" ||
            record.note.amount <= 0n ||
            record.note.amount >= 1n << 128n
        )
            throw new Error("invalid stored note context or amount");
        if (!["unspent", "unknown", "spent"].includes(record.spent))
            throw new Error("invalid spent state");
    }
    for (const record of Object.values(state.credits)) {
        const note = normalizeCreditDeliveryState(record.state).note;
        if (
            note.chainId !== scope.chainId ||
            note.protocolAddress !== BigInt(scope.protocolAddress) ||
            !["owner", "spender"].includes(record.role) ||
            (record.role === "owner"
                ? note.ownerWalletIdentity
                : note.spenderWalletIdentity
            ).toLowerCase() !== scope.ownerAddress.toLowerCase() ||
            (record.grantStatus !== undefined && ![0, 1, 2].includes(record.grantStatus)) ||
            !["unspent", "unknown", "spent"].includes(record.spent)
        )
            throw new Error("invalid stored Credit context or role");
    }
    for (const record of [...Object.values(state.notes), ...Object.values(state.credits)]) {
        if (
            !/^0x[0-9a-fA-F]{64}$/.test(record.commitment) ||
            BigInt(record.commitment) <= 0n ||
            BigInt(record.commitment) >= FIELD_MODULUS ||
            typeof record.treeId !== "bigint" ||
            record.treeId < 1n ||
            record.treeId >= 1n << 64n ||
            !Number.isInteger(record.leafIndex) ||
            record.leafIndex < 0 ||
            record.leafIndex >= 65536 ||
            typeof record.blockNumber !== "bigint" ||
            record.blockNumber < 0n ||
            !/^0x[0-9a-fA-F]{64}$/.test(record.blockHash)
        )
            throw new Error("invalid stored receipt position");
    }
    for (const [id, operation] of Object.entries(state.reservations))
        if (
            !state.operations[operation] ||
            (!state.notes[id] &&
                !Object.values(state.credits).some(
                    (record) => creditReservationKey(record.commitment) === id
                ) &&
                !isFrozenSubmission(state.operations[operation]!) &&
                !["submitted", "uncertain", "reorged"].includes(
                    state.operations[operation]!.status
                ))
        )
            throw new Error("orphan input reservation");
}
/** A stored encrypted blob and its CAS revision. No private state is exposed to adapters. */
export interface AtomicRecord {
    revision: number;
    data: Uint8Array;
}
export interface AtomicRecordStore {
    read(key: string): Promise<AtomicRecord | undefined>;
    compareAndSwap(key: string, previousRevision: number, next: AtomicRecord): Promise<boolean>;
}
export interface RecordWrite {
    key: string;
    record?: AtomicRecord;
}
export interface RecordRow extends AtomicRecord {
    key: string;
}
export interface PagedAtomicRecordStore extends AtomicRecordStore {
    count?(prefix: string): Promise<number>;
    readPage(prefix: string, after: string | undefined, limit: number): Promise<RecordRow[]>;
    compareAndSwapBatch(
        key: string,
        previousRevision: number,
        next: AtomicRecord,
        writes: readonly RecordWrite[]
    ): Promise<boolean>;
}
export function pageLimit(limit: number): void {
    if (!Number.isInteger(limit) || limit < 1 || limit > 256)
        throw Error("record page limit must be 1..256");
}
export function isPagedRecords(records: AtomicRecordStore): records is PagedAtomicRecordStore {
    return (
        "readPage" in records &&
        typeof records.readPage === "function" &&
        "compareAndSwapBatch" in records &&
        typeof records.compareAndSwapBatch === "function"
    );
}
export interface WalletRecordCodec {
    encode(value: WalletState, context: { key: string; revision: number }): Promise<Uint8Array>;
    decode(data: Uint8Array, context: { key: string; revision: number }): Promise<WalletState>;
}
export class TransactionalWalletStore implements WalletStore {
    readonly persistent: boolean;
    readonly #records: AtomicRecordStore;
    readonly #codec: WalletRecordCodec;
    readonly #rows: RecordWalletPersistence | undefined;
    readonly #writes: WalletWriteObservation;
    constructor(
        records: AtomicRecordStore,
        codec: WalletRecordCodec,
        options: { persistent: boolean; recentRecords?: number },
        writeDomain: { owner: object; namespace: string } = { owner: records, namespace: "" }
    ) {
        this.#writes = new WalletWriteObservation(
            writeDomain.owner,
            scopeKey,
            writeDomain.namespace
        );
        this.#records = records;
        this.#codec = new DecodedRecordCache(codec);
        this.persistent = options.persistent;
        if (isPagedRecords(records))
            this.#rows = new RecordWalletPersistence(
                records,
                this.#codec,
                options.recentRecords ?? 128
            );
    }
    observeWrites(scope: WalletScope) {
        return this.#writes.observeWrites(scope);
    }
    async readSnapshot(scope: WalletScope): Promise<WalletState> {
        if (this.#rows) return (await this.#rows.read(scope)).state;
        const key = scopeKey(scope),
            record = await this.#records.read(key);
        if (!record) return initialState(scope);
        const state = await this.#codec.decode(record.data, { key, revision: record.revision });
        if ((state as WalletState & { recordLayout?: string }).recordLayout)
            throw Error("wallet rows require paged atomic adapter capabilities");
        validateState(state, scope, record.revision);
        return state;
    }
    transaction<T>(scope: WalletScope, action: (draft: WalletState) => T): Promise<T> {
        const copied = { ...scope };
        return this.#writes.write(copied, () => this.#commit(copied, action));
    }
    async #commit<T>(scope: WalletScope, action: (draft: WalletState) => T): Promise<T> {
        if (action.constructor.name === "AsyncFunction")
            throw new Error("wallet transaction action must be synchronous");
        if (this.#rows) return this.#rows.transaction({ ...scope }, action);
        const copied = { ...scope },
            key = scopeKey(copied);
        for (let attempt = 0; attempt < 100; attempt++) {
            const draft = await this.readSnapshot(copied),
                previous = draft.revision;
            const result = action(draft);
            if (result && typeof result === "object" && "then" in result) {
                Promise.resolve(result).catch(() => {});
                throw new Error("wallet transaction action must be synchronous");
            }
            validateState(draft, copied, previous);
            if (!Number.isSafeInteger(previous + 1))
                throw new Error("wallet state revision exhausted");
            draft.revision = previous + 1;
            const data = await this.#codec.encode(draft, { key, revision: draft.revision });
            if (
                await this.#records.compareAndSwap(key, previous, {
                    revision: draft.revision,
                    data,
                })
            )
                return result;
        }
        throw new Error("wallet transaction contention limit exceeded");
    }
    async restoreReorgedOperations(
        scope: WalletScope,
        fromBlock: bigint,
        generation?: number
    ): Promise<void> {
        if (this.#rows) {
            const copied = { ...scope };
            await this.#writes.write(copied, () =>
                this.#rows!.restoreReorgedOperations(copied, fromBlock, generation)
            );
        }
    }
    async readSummary(scope: WalletScope): Promise<WalletState> {
        return this.#rows ? this.#rows.summary(scope) : this.readSnapshot(scope);
    }
    async readRecords(scope: WalletScope, query: WalletRecordQuery) {
        if (!this.#rows)
            throw Error(
                "paged wallet records require readPage and compareAndSwapBatch adapter capabilities"
            );
        return this.#rows.readRecords(scope, query);
    }
    toJSON() {
        return { walletStore: true, persistent: this.persistent };
    }
    [Symbol.for("nodejs.util.inspect.custom")]() {
        return this.toJSON();
    }
}
/** Explicitly nonpersistent reference storage; data never leaves this process. */
export class MemoryAtomicRecords implements PagedAtomicRecordStore {
    readonly #values = new Map<string, AtomicRecord>();
    async read(key: string): Promise<AtomicRecord | undefined> {
        const value = this.#values.get(key);
        return value ? { revision: value.revision, data: Uint8Array.from(value.data) } : undefined;
    }
    async count(prefix: string): Promise<number> {
        let count = 0;
        for (const key of this.#values.keys()) if (key.startsWith(prefix)) count++;
        return count;
    }
    async readPage(prefix: string, after: string | undefined, limit: number): Promise<RecordRow[]> {
        pageLimit(limit);
        return [...this.#values.keys()]
            .filter((key) => key.startsWith(prefix) && (!after || key > after))
            .sort()
            .slice(0, limit)
            .map((key) => ({
                ...this.#values.get(key)!,
                key,
                data: Uint8Array.from(this.#values.get(key)!.data),
            }));
    }
    async compareAndSwapBatch(
        key: string,
        previousRevision: number,
        next: AtomicRecord,
        writes: readonly RecordWrite[]
    ): Promise<boolean> {
        if ((this.#values.get(key)?.revision ?? 0) !== previousRevision) return false;
        const root = { revision: next.revision, data: Uint8Array.from(next.data) };
        const copy = writes.map((write) => ({
            key: write.key,
            ...(write.record
                ? {
                      record: {
                          revision: write.record.revision,
                          data: Uint8Array.from(write.record.data),
                      },
                  }
                : {}),
        }));
        for (const write of copy) {
            if (write.key === key) throw Error("batch cannot replace its guard");
        }
        for (const write of copy) {
            if (write.record) this.#values.set(write.key, write.record);
            else this.#values.delete(write.key);
        }
        this.#values.set(key, root);
        return true;
    }
    async compareAndSwap(
        key: string,
        previousRevision: number,
        next: AtomicRecord
    ): Promise<boolean> {
        if ((this.#values.get(key)?.revision ?? 0) !== previousRevision) return false;
        this.#values.set(key, { revision: next.revision, data: Uint8Array.from(next.data) });
        return true;
    }
}
