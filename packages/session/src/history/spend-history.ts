import type { Hex } from "@invisi-labs/protocol/contracts";
import { extractDiscoveryFacts } from "@invisi-labs/sdk/session-support";
import type { PublicHistory } from "../public-history/history";
import { compactPages, compactSpan } from "../public-history/compact";
import type { WalletStore, WalletScope } from "../storage/state";
import { projectSpends, spentInputs, indexSpends } from "./spends";

/** History needs the encrypted archive, including spent notes that left hot storage. */
export async function readHistoryState(
    store: WalletStore,
    scope: WalletScope,
    currentOnly: boolean,
    signal?: AbortSignal
) {
    signal?.throwIfAborted();
    const state =
        store.readSummary && store.readRecords
            ? await store.readSummary(scope)
            : await store.readSnapshot(scope);
    const uncertain = new Set<string>();
    if (
        !store.readRecords ||
        !store.readSummary ||
        (currentOnly && (!state.compactHistory || !state.observedThrough || state.invalidated))
    )
        return { state, uncertain };
    for (const kind of ["notes", "operations", "unresolvedDeliveries"] as const) {
        if (kind === "unresolvedDeliveries" && !state.unresolvedDeliveryCount) continue;
        const records: Record<string, unknown> = {};
        let cursor: string | undefined;
        do {
            signal?.throwIfAborted();
            const page = await store.readRecords(scope, {
                kind,
                limit: 128,
                ...(cursor ? { cursor } : {}),
            });
            if (page.revision !== state.revision) throw Error("wallet history changed; retry");
            for (const item of page.items) {
                if (item.canonical === "unknown") {
                    if (kind === "notes") uncertain.add(item.id);
                    if (currentOnly && kind !== "unresolvedDeliveries") continue;
                    if (!currentOnly)
                        state.invalidated = "Historical record requires canonical reconciliation";
                }
                records[item.id] = item.value;
            }
            cursor = page.nextCursor;
        } while (cursor);
        state[kind] = records as never;
    }
    return { state, uncertain };
}

export async function readSpendHistory(
    store: WalletStore,
    scope: WalletScope,
    token?: Hex,
    signal?: AbortSignal
) {
    const { state, uncertain } = await readHistoryState(store, scope, true, signal);
    const inputs = await spentInputs(state, signal);
    const history = projectSpends(state, inputs, token, uncertain);
    return { state, inputs, history };
}

/** One interruptible page. Never move account discovery or modify payment records. */
export async function repairSpends(
    store: WalletStore,
    scope: WalletScope,
    source: PublicHistory,
    { fromBlock, signal }: { fromBlock?: bigint; signal?: AbortSignal }
): Promise<bigint | undefined> {
    signal?.throwIfAborted();
    if (source.source !== "compact") return;
    const { state, inputs, history } = await readSpendHistory(store, scope, undefined, signal);
    const start = history.repairFrom,
        tip = state.discoveryThrough;
    signal?.throwIfAborted();
    if (start === undefined || !tip) return;
    const lo = fromBlock !== undefined && fromBlock > start ? fromBlock : start;
    if (lo > tip.number) return;
    const hi = lo + compactSpan - 1n < tip.number ? lo + compactSpan - 1n : tip.number;
    const { reader, protocol, protocolRpc } = source.options;
    const checkTip = async () => {
        signal?.throwIfAborted();
        const canonical = await reader.getBlock(tip.number);
        if (
            canonical.number !== tip.number ||
            canonical.hash !== tip.hash ||
            (await source.snapshot()).generation !== state.publicHistoryGeneration
        )
            throw Error("compact history changed during spend repair");
    };
    await checkTip();
    const range = { fromBlock: lo, toBlock: hi, direction: "forward" as const };
    for await (const page of compactPages(reader, protocol, protocolRpc, range, 100, signal)) {
        if (page.fromBlock !== lo || page.block.number < lo || page.block.number > hi)
            throw Error("unexpected spend repair coverage");
        const { spends } = extractDiscoveryFacts(page.logs, protocol.context, page.block.number);
        const known = Object.fromEntries([...inputs].map(([id, note]) => [id, note.commitment]));
        const changed = await indexSpends(state, source, spends, known, false, signal);
        await checkTip();
        signal?.throwIfAborted();
        if (changed) {
            await store.transaction(scope, (draft) => {
                signal?.throwIfAborted();
                if (draft.revision !== state.revision)
                    throw Error("wallet changed during spend repair");
                draft.spendIndex = state.spendIndex!;
            });
        }
        return page.block.number < tip.number ? page.block.number + 1n : undefined;
    }
    throw Error("missing compact spend repair coverage");
}
