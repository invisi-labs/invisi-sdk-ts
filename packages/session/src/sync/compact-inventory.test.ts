import { expect, it } from "vitest";
import { inventoryChanges } from "./compact-inventory";
import type { PublicHistoryPage } from "../public-history/store";
import { initialState } from "../storage/store";

const hash = ("0x" + "12".repeat(32)) as `0x${string}`;
const address = ("0x" + "ab".repeat(20)) as `0x${string}`;
const head = { number: 15n, hash, parentHash: hash, timestamp: 200n };
const base = {
    ...initialState({
        namespace: "test",
        chainId: 97n,
        protocolAddress: address,
        ownerAddress: address,
    }),
    compactAuditAt: 100n,
    compactHistory: true as const,
    publicHistoryGeneration: 2,
    observedThrough: { number: 12n, hash },
};
const options = { inventoryOnly: true, compactHistory: true, historyGeneration: 2 };
const range: PublicHistoryPage = {
    fromBlock: 13n,
    block: head,
    headers: [head],
    receipts: [],
    logs: [],
    verifiedPositions: [],
};
it("isolates compact spends and requires a full audit on a gap, reset, generation change or non-discovery read", () => {
    const page = {
        ...range,
        logs: [{ address, eventName: "NoteStateTransition", args: { nullifiers: [hash] } }],
    } as PublicHistoryPage;
    expect(inventoryChanges(base, page, options, head)).toEqual(new Set([hash]));
    expect(inventoryChanges(base, { ...page, fromBlock: 14n }, options, head)).toBeUndefined();
    expect(inventoryChanges(base, page, { ...options, reset: true }, head)).toBeUndefined();
    expect(
        inventoryChanges(base, page, { ...options, historyGeneration: 3 }, head)
    ).toBeUndefined();
    expect(
        inventoryChanges(base, page, { ...options, inventoryOnly: false }, head)
    ).toBeUndefined();
    expect(inventoryChanges(base, page, options, { ...head, number: 16n })).toBeUndefined();
});
it.each(["CreditRevoked", "NoteStateTransition", "UnknownEvent"])(
    "never treats an unresolved %s as empty",
    (eventName) => {
        const page = { ...range, logs: [{ address, eventName, args: {} }] } as PublicHistoryPage;
        expect(inventoryChanges(base, page, options, head)).toBeUndefined();
    }
);
