import { expect, it, vi } from "vitest";
import { ProtocolRpcClient } from "@invisi-labs/rpc";
import { TrustedProvider } from "@invisi-labs/rpc/trusted-provider";
import { canonicalBlock, fixture } from "../../../../test-support/operation-fixture";
import { sessionOptions } from "../../../../test-support/session-options";
import { testOutput } from "../../../../test-support/test-output";
import { PublicHistory } from "../public-history/history";
import { WalletSession } from "./WalletSession";

async function view() {
    const h = await fixture();
    const request = {
        tokenAddress: h.context.tokenAddress,
        outputs: [],
        withdrawal: { to: h.wallet.ownerAddress, amount: 100n },
    };
    const publisher = new ProtocolRpcClient({
        url: "https://rpc.example/v1",
        deployment: h.protocol.deployment,
        fetch: async () => {
            throw Error("unexpected network");
        },
    });
    const trusted = new TrustedProvider(publisher, h.context);
    const rpc = publisher.withReader(trusted);
    const history = new PublicHistory({
        ...h.session.publicHistory.options,
        reader: trusted,
        protocolRpc: rpc,
        source: "compact",
    });
    const session = new WalletSession(sessionOptions({ ...h.options, publicHistory: history }));
    const paths = vi.fn(async () => [
        await h.membership.getMembership(
            h.context,
            { treeId: 1n, leafIndex: 0, commitment: h.leaf },
            canonicalBlock(12n)
        ),
    ]);
    vi.spyOn(rpc, "compactMembershipProvider").mockReturnValue({
        getMembership: h.membership.getMembership,
        getMemberships: paths,
    });
    const spent = vi.spyOn(trusted, "getCompactSpent").mockResolvedValue([false]);
    const dynamic = vi
        .spyOn(trusted, "previewNoteFacts")
        .mockResolvedValue({ block: canonicalBlock(12n), spent: [false], known: [true] });
    return { ...h, session, request, paths, spent, dynamic };
}

it("returns just the non-sendable quote and rechecks formal payments independently", async () => {
    const h = await view();
    const original = await h.store.readSnapshot(h.scope);
    const preview = await h.session.previewTransferFee(h.request);
    expect(Object.keys(preview).sort()).toEqual(["deadline", "gas", "intent", "proofCapacity"]);
    expect(preview.intent.sendable).toBe(false);
    expect(preview.intent.data).toMatch(/^0x/);
    expect(preview.proofCapacity).toBeGreaterThan(0);
    expect(h.paths).toHaveBeenCalledTimes(1);
    expect(h.spent).toHaveBeenCalledTimes(1);
    await h.session.previewTransferFee(h.request);
    expect(h.paths).toHaveBeenCalledTimes(1);
    expect(h.dynamic).toHaveBeenCalledTimes(1);
    expect(h.dynamic.mock.calls[0]![1]).toHaveLength(1);
    expect(h.dynamic.mock.calls[0]![2]).toHaveLength(1);
    expect(await h.store.readSnapshot(h.scope)).toEqual(original);
    const live = vi.spyOn(h.reader, "isSpent").mockResolvedValue([true]);
    await expect(h.session.prepareTransfer(h.request)).rejects.toThrow(/spent/);
    expect(live).toHaveBeenCalledOnce();
    expect(await h.store.readSnapshot(h.scope)).toEqual(original);
});

it("reuses only matching audited paths at the observation and never advances inventory", async () => {
    const h = await view();
    await h.store.transaction(h.scope, (draft) => {
        draft.compactHistory = true;
        draft.compactAuditAt = canonicalBlock(12n).timestamp;
        draft.notes[h.leaf]!.checkedThrough = draft.observedThrough!;
    });
    const before = await h.store.readSnapshot(h.scope);
    await h.session.previewTransferFee(h.request);
    await h.session.previewTransferFee(h.request);
    expect(h.paths).toHaveBeenCalledTimes(1);
    expect(h.spent).toHaveBeenCalledTimes(1);
    expect(h.dynamic).not.toHaveBeenCalled();
    expect(await h.store.readSnapshot(h.scope)).toEqual(before);
});

it("refreshes an expired root but never retries after a spent verdict or a transport failure", async () => {
    const h = await view();
    await h.session.previewTransferFee(h.request);
    h.dynamic.mockResolvedValueOnce({ block: canonicalBlock(12n), known: [false], spent: [false] });
    await h.session.previewTransferFee(h.request);
    expect(h.paths).toHaveBeenCalledTimes(2);
    h.dynamic.mockResolvedValueOnce({ block: canonicalBlock(12n), known: [true], spent: [true] });
    await expect(h.session.previewTransferFee(h.request)).rejects.toThrow(/spent/);
    h.dynamic.mockRejectedValueOnce(Error("preview unavailable"));
    await expect(h.session.previewTransferFee(h.request)).rejects.toThrow(/preview unavailable/);
    expect(h.paths).toHaveBeenCalledTimes(2);
});

it("rejects duplicates, a changed inventory and stale branch without writing to the wallet", async () => {
    const h = await view();
    await expect(
        h.session.previewTransferFee({ ...h.request, commitments: [h.leaf, h.leaf] })
    ).rejects.toThrow(/duplicate/);
    h.spent.mockImplementationOnce(async () => {
        await h.store.transaction(h.scope, (draft) => {
            draft.notes[h.leaf]!.spent = "spent";
        });
        return [false];
    });
    await expect(h.session.previewTransferFee(h.request)).rejects.toThrow(/wallet changed/);
    await h.store.transaction(h.scope, (draft) => {
        draft.publicHistoryGeneration = 99;
    });
    const before = await h.store.readSnapshot(h.scope);
    await expect(h.session.previewTransferFee(h.request)).rejects.toThrow(/resync/);
    expect(await h.store.readSnapshot(h.scope)).toEqual(before);
    expect(before.operations).toEqual({});
    expect(before.reservations).toEqual({});
});

it("supports shields and independent readers without registering an operation", async () => {
    const h = await fixture();
    const before = await h.store.readSnapshot(h.scope);
    const output = await testOutput(h, { to: h.bob.getAddress(), amount: 10n });
    const preview = await h.session.previewShieldFee({
        tokenAddress: h.context.tokenAddress,
        outputs: [output],
        funding: { payer: h.wallet.ownerAddress, amount: 10n, authorization: "signature" },
    });
    expect(preview.proofCapacity).toBeUndefined();
    expect(preview.intent.sendable).toBe(false);
    await h.session.previewTransferFee({ tokenAddress: h.context.tokenAddress, outputs: [output] });
    expect(await h.store.readSnapshot(h.scope)).toEqual(before);
});
