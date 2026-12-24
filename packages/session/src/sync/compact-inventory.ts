import type { CanonicalBlock } from "@invisi-labs/protocol";
import type { PublicHistoryPage } from "../public-history/store";
import type { WalletState } from "../storage/state";
import type { ApplyPageOptions } from "./WalletUpdater";

// Only a contiguous certified public page can extend the last independent read.
// A high indexed head alone says nothing about the intervening pages.
export function inventoryChanges(
    base: WalletState,
    page: PublicHistoryPage | undefined,
    options: ApplyPageOptions,
    head: CanonicalBlock
) {
    const prior = base.observedThrough;
    const audit = base.compactAuditAt;
    if (
        !page ||
        !prior ||
        !options.inventoryOnly ||
        !options.compactHistory ||
        !base.compactHistory ||
        options.reset ||
        base.invalidated ||
        base.compactRebuildCheckpoint ||
        options.refreshState === false ||
        options.creditOnly ||
        base.publicHistoryGeneration !== options.historyGeneration ||
        audit === undefined ||
        head.timestamp < audit ||
        head.timestamp - audit >= 300n ||
        prior.number > head.number ||
        page.fromBlock > prior.number + 1n ||
        (prior.number === head.number
            ? prior.hash !== head.hash
            : page.block.number !== head.number || page.block.hash !== head.hash) ||
        Object.keys(base.reservations).length ||
        Object.values(base.operations).some(
            (op) =>
                op.status === "submitted" ||
                op.status === "uncertain" ||
                op.status === "reorged" ||
                (op.transactionHash && !["confirmed", "failed", "expired"].includes(op.status))
        )
    )
        return;
    const spent = new Set<string>();
    for (const log of page.logs) {
        // Credit transitions can also change grant status. Unknown event formats
        // and Credit pages take the full path rather than asserting absence.
        switch (log.eventName) {
            case "NoteStateTransition": {
                const ids = (log.args as { nullifiers?: unknown }).nullifiers;
                if (!Array.isArray(ids)) return;
                for (const id of ids) {
                    if (typeof id !== "string" || !/^0x[0-9a-f]{64}$/i.test(id)) return;
                    spent.add(id.toLowerCase());
                }
                break;
            }
            case "NoteOperation":
            case "NoteOutputs":
            case "TreeCreated":
            case "CommitmentsInserted":
            case "PublicDeposit":
            case "PublicWithdrawal":
            case "BroadcasterFee":
            case "TransactAggregated":
                break;
            default:
                return;
        }
    }
    return spent;
}
