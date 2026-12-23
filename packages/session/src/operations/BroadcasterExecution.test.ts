import { expect, it } from "vitest";
import { fixture } from "../../../../test-support/operation-fixture";
import { sessionOptions } from "../../../../test-support/session-options";
import { quoteClient } from "../../../../test-support/broadcaster-fixture";
import type { EventsRange } from "@invisi-labs/rpc";
import type { CanonicalBlock } from "@invisi-labs/protocol";
import { authorizeOperation, testDecryptor } from "../../../../test-support/native-wallet";
import { PublicHistory } from "../public-history/history";
import { PublicHistoryStore } from "../public-history/store";
import { MemoryAtomicRecords } from "../storage/store";
import { WalletSession } from "../wallet/WalletSession";
import { prover } from "./Operation-fixtures";

it("rejects a managed quote execution conflict before computing a proof", async () => {
    const h = await fixture();
    const backend = prover();
    let calls = 0;
    const original = backend.prove;
    backend.prove = async (request) => {
        calls++;
        return original(request);
    };
    const session = new WalletSession(sessionOptions({ ...h.options, prover: backend }));
    const prepared = await session.prepareTransfer({
        tokenAddress: "0x2222222222222222222222222222222222222222",
        outputs: [],
        withdrawal: { to: h.bob.ownerAddress, amount: 90n },
    });
    const quoted = await quoteClient(h.context).quote(prepared, { maxFeeAmount: 10n });
    const authorized = await authorizeOperation(quoted);
    await expect(authorized.prove({ execution: "aggregate" })).rejects.toThrow(/execution/);
    expect(calls).toBe(0);
    const ready = await authorized.prove();
    expect(ready.status).toBe("ready");
    expect(calls).toBe(1);
});

it("stores scheduled cancellation capability before returning a managed quote without an App callback", async () => {
    const h = await fixture();
    const session = new WalletSession(sessionOptions({ ...h.options, prover: prover() }));
    const prepared = await session.prepareTransfer({
        tokenAddress: h.context.tokenAddress,
        outputs: [],
        withdrawal: { to: h.bob.ownerAddress, amount: 90n },
    });
    const quoted = await quoteClient(h.context).quote(prepared, {
        maxFeeAmount: 10n,
        schedule: { publishAfter: BigInt(Math.floor(Date.now() / 1000) + 60) },
    });
    const handle = quoted.broadcasterScheduleHandle();
    expect(handle?.id).toBeUndefined();
    const recovered = await session.resume(quoted.id);
    expect(recovered.broadcasterScheduleHandle()).toEqual(handle);
});

async function scheduledOpaqueFixture(
    source?: Awaited<ReturnType<typeof fixture>>,
    publicHistory?: PublicHistory
) {
    const { BroadcasterClient } = await import("@invisi-labs/sdk");
    const h = source ?? (await fixture());
    const session = new WalletSession(
        sessionOptions({
            ...h.options,
            prover: prover(),
            ...(publicHistory
                ? { publicHistory, protocolRpc: publicHistory.options.protocolRpc }
                : {}),
        })
    );
    const base = quoteClient(h.context);
    const calls: { method: string; body: any }[] = [];
    const service = { lose: false, relayOffline: false };
    const client = new BroadcasterClient({ ...base.configuration }, async (request) => {
        if (service.relayOffline) throw Error("Relay offline");
        const body = (request.params as any[])[0];
        calls.push({ method: request.method, body: structuredClone(body) });
        if (
            [
                "broadcaster_submitTransaction",
                "broadcaster_cancelTransaction",
                "broadcaster_getTransactionStatus",
            ].includes(request.method)
        ) {
            if (request.method === "broadcaster_submitTransaction" && service.lose) {
                service.lose = false;
                throw Error("Lost allocated-ID response");
            }
            return {
                jsonrpc: "2.0",
                id: request.id,
                result: {
                    id: "merchant-job-123",
                    state:
                        request.method === "broadcaster_cancelTransaction"
                            ? "cancelled"
                            : "scheduled",
                    publishAfter: String(Math.floor(Date.now() / 1000) + 60),
                    executeBefore: String(Math.floor(Date.now() / 1000) + 360),
                },
            };
        }
        return base.transport(request);
    });
    const prepared = await session.prepareTransfer({
        tokenAddress: h.context.tokenAddress,
        outputs: [],
        withdrawal: { to: h.bob.ownerAddress, amount: 90n },
    });
    const quoted = await client.quote(prepared, {
        maxFeeAmount: 10n,
        schedule: { publishAfter: BigInt(Math.floor(Date.now() / 1000) + 60) },
    });
    const ready = await (await authorizeOperation(quoted)).prove();
    return { ...h, session, client, ready, calls, service };
}

it.each([false, true])(
    "keeps a broadcast locked across compact rewind and restart (lost acknowledgement: %s)",
    async (lost) => {
        const h = await scheduledOpaqueFixture();
        h.service.lose = lost;
        if (lost)
            await expect(h.client.submit(h.ready)).rejects.toThrow("Lost allocated-ID response");
        else await h.client.submit(h.ready);

        const store = new PublicHistoryStore(new MemoryAtomicRecords(), { persistent: false });
        const protocolRpc = {
            ...h.membership,
            async *scanEvents() {
                throw Error("Operation recovery should not start a scan");
            },
        };
        const history = new PublicHistory({
            store,
            protocol: h.protocol,
            reader: h.reader,
            protocolRpc,
            source: "compact",
        });
        const anchor = await h.reader.getBlock(12n);
        const { generation } = await history.snapshot();
        await h.store.transaction(h.scope, (state) => {
            state.compactHistory = true;
            state.compactFinalized = anchor;
            state.publicHistoryGeneration = generation;
            state.discoveryThrough = { number: 13n, hash: `0x${"aa".repeat(32)}` };
        });
        await store.rewind(history.scope, anchor.number, anchor);

        const reopened = new WalletSession(
            sessionOptions({ ...h.options, protocolRpc, publicHistory: history, prover: prover() })
        );
        // A lost acknowledgement must not let the original handle replay the request,
        // even before resume() has invalidated that handle.
        await reopened.balance(h.context.tokenAddress);
        if (lost) await expect(h.client.submit(h.ready)).rejects.toThrow(/stale|not ready/);
        const recovered = await reopened.resume(h.ready.id);
        expect(recovered.status).toBe("reorged");
        expect(recovered.broadcasterScheduleHandle()?.id).toBe(
            lost ? undefined : "merchant-job-123"
        );
        await expect(h.client.submit(h.ready)).rejects.toThrow(/stale/);
        await expect(h.client.submit(recovered)).rejects.toThrow(/not ready/);
        const reconciled = await recovered.reconcile();
        expect(reconciled.status).toBe("uncertain");
        await expect(h.client.submit(reconciled)).rejects.toThrow(/not ready/);
        const state = await h.store.readSnapshot(h.scope);
        expect(state.discoveryThrough?.number).toBe(anchor.number);
        expect(state.reservations[h.leaf]).toBe(h.ready.id);
        expect(h.calls.filter((c) => c.method === "broadcaster_submitTransaction")).toHaveLength(1);
    }
);

it("never creates a remote job just to cancel a never-submitted managed schedule", async () => {
    const h = await scheduledOpaqueFixture();
    const before = h.calls.length;
    await expect(h.client.cancel(h.ready)).rejects.toThrow(/has not been submitted/);
    expect(h.calls).toHaveLength(before);
    expect((await h.store.readSnapshot(h.scope)).reservations[h.leaf]).toBe(h.ready.id);
    expect(h.calls.some((call) => call.method === "broadcaster_submitTransaction")).toBe(false);
});
it("requires explicit frozen-payload recovery before cancelling an ID-less attempted schedule", async () => {
    const h = await scheduledOpaqueFixture();
    h.service.lose = true;
    await expect(h.client.submit(h.ready)).rejects.toThrow("Lost allocated-ID response");
    const recovered = await h.session.resume(h.ready.id);
    expect(recovered.broadcasterScheduleHandle()?.id).toBeUndefined();
    const callsBeforeCancel = h.calls.length;
    await expect(h.client.cancel(recovered)).rejects.toThrow(/original frozen submission/);
    expect(h.calls).toHaveLength(callsBeforeCancel);
    expect((await h.store.readSnapshot(h.scope)).reservations[h.leaf]).toBe(h.ready.id);
    await h.client.submit(recovered);
    const cancelled = await h.client.cancel(recovered);
    expect(cancelled.state).toBe("cancelled");
    const requests = h.calls.filter((call) => call.method === "broadcaster_submitTransaction");
    expect(requests).toHaveLength(2);
    expect(requests[0]!.body).toEqual(requests[1]!.body);
    expect(h.calls.find((call) => call.method === "broadcaster_cancelTransaction")!.body.id).toBe(
        "merchant-job-123"
    );
    expect(h.calls.some((call) => call.method === "broadcaster_getTransactionStatus")).toBe(false);
});
it("recovers acknowledgement-store failure by replay, then persists and queries only the allocated ID", async () => {
    const h = await scheduledOpaqueFixture();
    let failAck = true;
    const original = h.store.transaction.bind(h.store);
    h.store.transaction = (scope, update) =>
        original(scope, (state) => {
            const result = update(state);
            if (
                failAck &&
                Object.values(state.operations).some(
                    (record) =>
                        (record.payload as any)?.broadcasterSubmissionId === "merchant-job-123"
                )
            )
                throw Error("Acknowledgement commit failed");
            return result;
        });
    await expect(h.client.submit(h.ready)).rejects.toThrow("Acknowledgement commit failed");
    const recovered = await h.session.resume(h.ready.id);
    expect(recovered.broadcasterScheduleHandle()?.id).toBeUndefined();
    failAck = false;
    expect((await h.client.submit(recovered)).id).toBe("merchant-job-123");
    const savedIdRecovery = await h.session.resume(h.ready.id);
    expect(savedIdRecovery.broadcasterScheduleHandle()?.id).toBe("merchant-job-123");
    await h.client.submit(savedIdRecovery);
    const requests = h.calls.filter((call) => call.method === "broadcaster_submitTransaction");
    expect(requests).toHaveLength(2);
    expect(requests[0]!.body).toEqual(requests[1]!.body);
    expect(h.calls.at(-1)!.body.id).toBe("merchant-job-123");
});

it("uses the saved opaque ID after a committed acknowledgement loses its local response", async () => {
    const h = await scheduledOpaqueFixture();
    let loseCommittedAck = true;
    const original = h.store.transaction.bind(h.store);
    h.store.transaction = async (scope, update) => {
        let acknowledgement = false;
        const result = await original(scope, (state) => {
            const value = update(state);
            acknowledgement = Object.values(state.operations).some(
                (record) => (record.payload as any)?.broadcasterSubmissionId === "merchant-job-123"
            );
            return value;
        });
        if (loseCommittedAck && acknowledgement) {
            loseCommittedAck = false;
            throw Error("Committed acknowledgement response lost");
        }
        return result;
    };
    await expect(h.client.submit(h.ready)).rejects.toThrow(
        "Committed acknowledgement response lost"
    );
    expect(h.ready.broadcasterScheduleHandle()?.id).toBeUndefined();
    const recovered = await h.client.submit(h.ready);
    expect(recovered.id).toBe("merchant-job-123");
    expect(h.ready.broadcasterScheduleHandle()?.id).toBe(recovered.id);
    expect(h.calls.filter((call) => call.method === "broadcaster_submitTransaction")).toHaveLength(
        1
    );
    expect(h.calls.at(-1)!.method).toBe("broadcaster_getTransactionStatus");
    expect(h.calls.at(-1)!.body.id).toBe(recovered.id);
});

it("reconciles an acknowledged cancellation through the client while the relay is offline", async () => {
    const h = await scheduledOpaqueFixture();
    await h.client.submit(h.ready);
    const getBlock = h.reader.getBlock;
    h.reader.getBlock = async () => {
        throw Error("Canonical chain unavailable");
    };
    await expect(h.client.cancel(h.ready)).rejects.toThrow("Canonical chain unavailable");
    const uncertain = await h.store.readSnapshot(h.scope);
    expect((uncertain.operations[h.ready.id]!.payload as any).broadcasterCancelled).toBe(true);
    expect(uncertain.reservations[h.leaf]).toBe(h.ready.id);
    expect(h.calls.filter((call) => call.method === "broadcaster_cancelTransaction")).toHaveLength(
        1
    );
    h.reader.getBlock = getBlock;
    h.service.relayOffline = true;
    const recovered = await h.session.resume(h.ready.id);
    const cancelled = await h.client.cancel(recovered);
    expect(cancelled).toMatchObject({ id: "merchant-job-123", state: "cancelled" });
    expect((await h.store.readSnapshot(h.scope)).reservations[h.leaf]).toBeUndefined();
    expect(h.calls.filter((call) => call.method === "broadcaster_cancelTransaction")).toHaveLength(
        1
    );
    expect(await h.client.cancel(recovered)).toEqual(cancelled);
});

it("keeps a cancellation reservation when an input was consumed before canonical reconciliation", async () => {
    const h = await scheduledOpaqueFixture();
    await h.client.submit(h.ready);
    h.reader.isSpent = async (_, words) => words.map(() => true);
    await expect(h.client.cancel(h.ready)).rejects.toThrow(/consumed/);
    const snapshot = await h.store.readSnapshot(h.scope);
    expect((snapshot.operations[h.ready.id]!.payload as any).broadcasterCancelled).toBe(true);
    expect(snapshot.reservations[h.leaf]).toBe(h.ready.id);
});

async function compactOpaqueFixture(source: "compact" | "receipts" = "compact") {
    const h = await fixture();
    const anchor = await h.reader.getBlock(12n);
    let branch = 0n;
    const hash = (n: bigint) =>
        ("0x" +
            (n >= 13n ? n + branch : n).toString(16).padStart(64, "0")) as CanonicalBlock["hash"];
    h.reader.getBlock = async (number) => ({
        number,
        hash: hash(number),
        parentHash: hash(number ? number - 1n : 0n),
        timestamp: anchor.timestamp + number - anchor.number,
    });
    const available = (block: CanonicalBlock) => ({ block, status: "available" as const });
    let height = 13n;
    const protocolRpc = {
        ...h.membership,
        getStatus: async () => {
            const tip = await h.reader.getBlock(height);
            return {
                indexedHead: tip,
                finality: {
                    latest: available(tip),
                    safe: available(anchor),
                    finalized: available(anchor),
                },
            };
        },
        getNoteUpdates: async (_: unknown, range: { toBlock: bigint }) => ({
            block: await h.reader.getBlock(range.toBlock),
            notes: [],
        }),
        getCreditTransitions: async (_: unknown, range: { toBlock: bigint }) => ({
            block: await h.reader.getBlock(range.toBlock),
            transitions: [],
        }),
        async *scanEvents(_context: unknown, range: EventsRange) {
            yield {
                covered: {
                    from: range.fromBlock,
                    through: range.toBlock,
                    endHash: hash(range.toBlock),
                },
                blocks: [],
            };
        },
    };
    const newHistory = (mode = source) =>
        new PublicHistory({
            store: new PublicHistoryStore(new MemoryAtomicRecords(), { persistent: false }),
            protocol: h.protocol,
            reader: h.reader,
            protocolRpc,
            source: mode,
        });
    const history = newHistory();
    const wallet = await scheduledOpaqueFixture(h, history);
    wallet.service.lose = true;
    await expect(wallet.client.submit(wallet.ready)).rejects.toThrow("Lost allocated-ID response");
    h.reader.getLatestBlockNumber = async () => height;
    if (source === "receipts") await history.synchronize();
    await wallet.session.scanHistory(testDecryptor, { inventoryOnly: true });
    const open = (publicHistory: PublicHistory) =>
        new WalletSession(
            sessionOptions({ ...h.options, protocolRpc, publicHistory, prover: prover() })
        );
    return {
        ...wallet,
        history,
        newHistory,
        open,
        fork: () => {
            branch += 1000n;
        },
        advance: (next = 14n) => {
            height = next;
        },
        submits: () => wallet.calls.filter((c) => c.method === "broadcaster_submitTransaction"),
    };
}

it.each([false, true])(
    "blocks a lost-response retry after public rewind, with a prior balance read %s",
    async (read) => {
        const h = await compactOpaqueFixture();
        h.fork();
        await h.session.synchronizeHistory({ fromBlock: 13n, toBlock: 13n });
        if (read) await h.session.balance(h.context.tokenAddress);
        await expect(h.client.submit(h.ready)).rejects.toThrow(/not ready/);
        const state = await h.store.readSnapshot(h.scope);
        expect(state.publicHistoryGeneration).toBe((await h.history.snapshot()).generation);
        expect(state.operations[h.ready.id]?.status).toBe("reorged");
        expect(state.reservations[h.leaf]).toBe(h.ready.id);
        expect(h.submits()).toHaveLength(1);
    }
);

it("rechecks the branch after committing a retry and before issuing its request", async () => {
    const h = await compactOpaqueFixture();
    const original = h.store.transaction.bind(h.store);
    const old = (await h.store.readSnapshot(h.scope)).operations[h.ready.id]!.payload as {
        broadcasterAttemptToken: string;
    };
    let changed = false;
    h.store.transaction = async (scope, update) => {
        const result = await original(scope, update);
        const saved = (await h.store.readSnapshot(scope)).operations[h.ready.id]!
            .payload as typeof old;
        if (!changed && saved.broadcasterAttemptToken !== old.broadcasterAttemptToken) {
            changed = true;
            h.fork();
            await h.session.synchronizeHistory({ fromBlock: 13n, toBlock: 13n });
        }
        return result;
    };
    await expect(h.client.submit(h.ready)).rejects.toThrow(/wallet/);
    expect(changed).toBe(true);
    expect(h.submits()).toHaveLength(1);
    expect((await h.store.readSnapshot(h.scope)).reservations[h.leaf]).toBe(h.ready.id);
});

it("recovers the compact suffix when payment reconciliation sees the fork first", async () => {
    const h = await compactOpaqueFixture();
    h.fork();
    await expect(h.ready.reconcile()).rejects.toThrow(/canonical operation checkpoint changed/);
    await h.session.scanHistory(testDecryptor, { inventoryOnly: true });
    expect(await h.session.getScanStatus()).toMatchObject({ isSynced: true, finalizedHeight: 12n });
    const state = await h.store.readSnapshot(h.scope);
    expect(state.operations[h.ready.id]?.status).toBe("reorged");
    expect(state.reservations[h.leaf]).toBe(h.ready.id);
    expect(h.submits()).toHaveLength(1);
});

it.each([false, true])(
    "permits frozen retries only on the original branch after a cache replacement and rebuild, fork %s",
    async (fork) => {
        const h = await compactOpaqueFixture();
        if (fork) h.fork();
        const reopened = h.open(h.newHistory());
        await reopened.scanHistory(testDecryptor, {
            reset: true,
            inventoryOnly: true,
            refreshState: false,
        });
        const recovered = await reopened.resume(h.ready.id);
        if (fork) {
            expect(recovered.status).toBe("reorged");
            await expect(h.client.submit(recovered)).rejects.toThrow(/not ready/);
            expect(h.submits()).toHaveLength(1);
        } else {
            await expect(h.client.submit(recovered)).resolves.toMatchObject({
                id: "merchant-job-123",
            });
            expect(h.submits()).toHaveLength(2);
            expect(h.submits()[1]!.body).toEqual(h.submits()[0]!.body);
        }
        expect((await h.store.readSnapshot(h.scope)).reservations[h.leaf]).toBe(h.ready.id);
    }
);

it.each([false, true])(
    "defers retries across an offline rebuild without a comparable endpoint until online verification, fork %s",
    async (fork) => {
        const h = await compactOpaqueFixture();
        if (fork) h.fork();
        h.advance();
        const history = h.newHistory();
        await history.synchronize();
        await h.open(history).scanHistory(testDecryptor, { reset: true, offline: true });
        const reopened = h.open(history);
        const pending = await reopened.resume(h.ready.id);
        await expect(h.client.submit(pending)).rejects.toThrow(/canonical resync/);
        await expect(pending.validateSubmission()).rejects.toThrow(/canonical resync/);
        expect((await reopened.getScanStatus()).isSynced).toBe(false);
        expect((await reopened.getFundsStatus(h.context.tokenAddress)).areFundsSpendable).toBe(
            false
        );
        expect((await reopened.balance(h.context.tokenAddress)).availableKnown).toBeNull();
        expect((await reopened.getHistoryPage({ direction: "outgoing" })).items[0]?.canonical).toBe(
            "unknown"
        );
        expect(h.submits()).toHaveLength(1);
        await reopened.scanHistory(testDecryptor, { inventoryOnly: true });
        const recovered = await reopened.resume(h.ready.id);
        if (fork) {
            expect(recovered.status).toBe("reorged");
            await expect(h.client.submit(recovered)).rejects.toThrow(/not ready/);
            expect(h.submits()).toHaveLength(1);
        } else {
            await h.client.submit(recovered);
            expect(h.submits()[1]!.body).toEqual(h.submits()[0]!.body);
        }
    }
);

it("keeps all outstanding input claims after consecutive forks and one payment resolves", async () => {
    const h = await compactOpaqueFixture();
    await h.store.transaction(h.scope, (state) => {
        state.operations.prior = {
            id: "prior",
            status: "failed",
            inputs: [h.leaf],
            payload: { externalized: true, generation: 0 },
            transactionHash: ("0x" + "45".repeat(32)) as CanonicalBlock["hash"],
        };
    });
    h.fork();
    await h.session.scanHistory(testDecryptor, { inventoryOnly: true });
    const first = await h.store.readSnapshot(h.scope);
    expect(first.operations.prior?.status).toBe("reorged");
    expect(first.operations[h.ready.id]?.status).toBe("reorged");
    expect(first.reservations[h.leaf]).toBe(h.ready.id);
    await h.store.transaction(h.scope, (state) => {
        const attempted = state.operations[h.ready.id]!.payload as {
            broadcasterCancelled?: boolean;
        };
        attempted.broadcasterCancelled = true;
    });
    const recovered = await h.session.resume(h.ready.id);
    expect((await recovered.reconcile()).status).toBe("failed");
    expect((await h.store.readSnapshot(h.scope)).reservations[h.leaf]).toBe("prior");
    h.fork();
    const again = h.open(h.history);
    await again.scanHistory(testDecryptor, { inventoryOnly: true });
    expect((await again.getScanStatus()).isSynced).toBe(true);
    expect((await h.store.readSnapshot(h.scope)).reservations[h.leaf]).toBe("prior");
    expect((await again.balance(h.context.tokenAddress)).availableKnown).toBe(0n);
    expect(h.submits()).toHaveLength(1);
});

for (const source of ["compact", "receipts"] as const) {
    it.each([false, true])(
        `checks the original branch before retrying a lost response with a replacement ${source} cache (fork %s)`,
        async (fork) => {
            const h = await compactOpaqueFixture(source);
            const account = (await h.store.readSnapshot(h.scope)).discoveryThrough!;
            if (fork) h.fork();
            h.advance();
            const history = h.newHistory();
            await history.synchronize();
            const reopened = h.open(history);
            const tip = (await history.snapshot()).through!;
            expect(account.number).toBe(13n);
            expect(tip.number).toBe(14n);
            expect(tip.parentHash !== account.hash).toBe(fork);
            const recovered = await reopened.resume(h.ready.id);
            if (fork) {
                await expect(h.client.submit(recovered)).rejects.toThrow(
                    /canonical resync|branch changed|not ready/
                );
                expect(h.submits()).toHaveLength(1);
            } else {
                await expect(h.client.submit(recovered)).resolves.toMatchObject({
                    id: "merchant-job-123",
                });
                expect(h.submits()).toHaveLength(2);
                expect(h.submits()[1]!.body).toEqual(h.submits()[0]!.body);
                await h.client.submit(await reopened.resume(h.ready.id));
                expect(h.calls.at(-1)?.method).toBe("broadcaster_getTransactionStatus");
                expect(h.submits()).toHaveLength(2);
            }
            expect((await h.store.readSnapshot(h.scope)).reservations[h.leaf]).toBe(h.ready.id);
        }
    );
}

it.each([false, true])(
    "retains the original branch across a receipt audit and a second cache replacement (fork %s)",
    async (fork) => {
        const h = await compactOpaqueFixture();
        const audit = h.newHistory("receipts");
        await audit.synchronize();
        await h.open(audit).scanHistory(testDecryptor, { reset: true, inventoryOnly: true });
        const audited = await h.store.readSnapshot(h.scope);
        expect(audited.compactHistory).toBeUndefined();
        expect(audited.compactFinalized?.number).toBe(12n);
        expect(audited.operations[h.ready.id]?.submissionCheckpoint?.number).toBe(12n);
        if (fork) h.fork();
        h.advance(16n);
        const cache = h.newHistory();
        await cache.synchronize();
        const recovered = await h.open(cache).resume(h.ready.id);
        if (fork) {
            await expect(h.client.submit(recovered)).rejects.toThrow(
                /branch changed|canonical resync|not ready/
            );
            expect(h.submits()).toHaveLength(1);
        } else {
            await h.client.submit(recovered);
            expect(h.submits()[1]!.body).toEqual(h.submits()[0]!.body);
        }
        expect((await h.store.readSnapshot(h.scope)).reservations[h.leaf]).toBe(h.ready.id);
    }
);

it("rechecks the native branch when only the chain reader changes after persisting a retry", async () => {
    const h = await compactOpaqueFixture();
    const transaction = h.store.transaction.bind(h.store);
    const token = async () =>
        (
            (await h.store.readSnapshot(h.scope)).operations[h.ready.id]!.payload as {
                broadcasterAttemptToken: string;
            }
        ).broadcasterAttemptToken;
    const before = await token();
    let changed = false;
    h.store.transaction = async (scope, update) => {
        const result = await transaction(scope, update);
        if (!changed && (await token()) !== before) {
            changed = true;
            h.fork();
        }
        return result;
    };
    await expect(h.client.submit(h.ready)).rejects.toThrow(/branch changed/);
    expect(changed).toBe(true);
    expect(h.submits()).toHaveLength(1);
    expect((await h.store.readSnapshot(h.scope)).operations[h.ready.id]?.status).toBe("reorged");
    await h.session.scanHistory(testDecryptor, { inventoryOnly: true });
    const restored = await h.store.readSnapshot(h.scope);
    expect(restored.operations[h.ready.id]?.status).toBe("reorged");
    expect(restored.reservations[h.leaf]).toBe(h.ready.id);
});

it("permits exact recovery after a replacement cache rewound only above the original branch", async () => {
    const h = await compactOpaqueFixture();
    h.advance();
    const history = h.newHistory();
    await history.synchronize();
    const anchor = await h.reader.getBlock(13n);
    await history.options.store.rewind(history.scope, 13n, anchor);
    await history.synchronize();
    const restored = await h.open(history).resume(h.ready.id);
    await h.client.submit(restored);
    expect(h.submits()).toHaveLength(2);
    expect(h.submits()[1]!.body).toEqual(h.submits()[0]!.body);
});
