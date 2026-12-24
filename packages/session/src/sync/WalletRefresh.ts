import {
    compactHeads,
    retainCompactTarget,
    compactObservation,
    compactBackfill,
    compactTarget,
    CompactHistoryPendingError,
} from "../public-history/compact";
import { reconcileCompactWallet } from "../public-history/rewind";
import { readIndexedHead } from "./indexed-head";
import { firstScanRange } from "../public-history/scan-order";
import type { DeliveryDecryptor } from "@invisi-labs/primitives";
import type { WalletSessionInfrastructure } from "../operations/operation-types";
import type { WalletScope } from "../storage/state";
import { PublicHistory, reportProgress, type AcquiredHistoryPage } from "../public-history/history";
import { scanAccount } from "../public-history/scan";
import type { RefreshOptions, RefreshResult } from "./refresh";

export interface PendingWalletRefresh {
    readonly block: RefreshResult["block"];
    decrypt(decryptor: DeliveryDecryptor): Promise<RefreshResult>;
}
/** Public download commits page by page; private batches commit only after App authentication. */
export async function prepareWalletRefresh(
    options: WalletSessionInfrastructure,
    scope: WalletScope,
    settings: RefreshOptions,
    history: PublicHistory
): Promise<PendingWalletRefresh> {
    let base =
        history.source === "compact" && !settings.offline
            ? await reconcileCompactWallet(history, options.store!, scope)
            : await options.store!.readSnapshot(scope);
    let block: RefreshResult["block"];
    let staged: AcquiredHistoryPage | undefined;
    let scanThrough: bigint | undefined;
    if (settings.offline) {
        const snapshot = await history.snapshot();
        const target =
            settings.toBlock ?? snapshot.coverage?.at(-1)?.block.number ?? snapshot.through?.number;
        if (target === undefined) throw Error("public history has no complete checkpoint");
        const page = await history.options.store.pageAt(history.scope, target);
        const cached = page?.headers.find((h) => h.number === target);
        if (!cached) throw Error("public history target unavailable offline");
        block = cached;
    } else {
        const observation =
            history.source === "compact"
                ? await compactHeads(
                      history.options,
                      settings.signal,
                      settings.reset ? {} : { account: base }
                  )
                : undefined;
        const indexedHead = observation
            ? observation.indexedHead
            : settings.toBlock === undefined
              ? await readIndexedHead(
                    options.protocolRpc!,
                    options.protocol.context,
                    settings.signal
                )
              : undefined;
        const requested = settings.toBlock ?? indexedHead?.number;
        if (requested === undefined) throw Error("Protocol RPC has not indexed history");
        let target = requested;
        const size = settings.pageSize ?? 100;
        if (!Number.isInteger(size) || size < 1 || size > 256)
            throw Error("public page size must be 1..256");
        const lower = settings.fromBlock ?? history.scope.deploymentBlock;
        if (
            history.source === "compact" &&
            (typeof lower !== "bigint" ||
                typeof target !== "bigint" ||
                lower < history.scope.deploymentBlock ||
                (settings.toBlock !== undefined && lower > target) ||
                target > BigInt(Number.MAX_SAFE_INTEGER))
        )
            throw Error("Invalid compact wallet range");
        if (settings.reset && lower !== history.scope.deploymentBlock)
            throw Error("rebuild must start at protocol deployment");
        if (observation)
            base = await retainCompactTarget(
                history,
                options.store!,
                scope,
                base,
                observation,
                settings.signal
            );
        if (history.source === "compact" && indexedHead)
            target = compactTarget(lower, requested, indexedHead.number);
        const snapshot = await history.snapshot();
        const selectRange = () =>
            firstScanRange(
                base,
                snapshot,
                history.scope.deploymentBlock,
                lower,
                target,
                size,
                !!settings.reset,
                history.source === "compact",
                true
            );
        const stagingOptions = {
            pageSize: size,
            ...(observation ? { [compactObservation]: observation } : {}),
            ...(settings.signal ? { signal: settings.signal } : {}),
            ...(settings.onProgress
                ? {
                      onProgress: (progress: import("../public-history/history").HistoryProgress) =>
                          reportProgress(settings.onProgress, { ...progress, target: requested }),
                  }
                : {}),
        };
        let initial = selectRange();
        if (initial) {
            while (true) {
                try {
                    staged = await history.acquirePage(initial.fromBlock, initial.toBlock, {
                        ...stagingOptions,
                        ...(initial.joined ? { [compactBackfill]: true } : {}),
                        ...(history.source === "compact" ? { direction: initial.direction } : {}),
                    });
                    break;
                } catch (error) {
                    // A healthy but lagging tip cannot block older private recovery.
                    // Only skip an unindexed interval, never an RPC or validation failure.
                    if (
                        !(error instanceof CompactHistoryPendingError) ||
                        initial.fromBlock <= lower
                    )
                        throw error;
                    target = initial.fromBlock - 1n;
                    initial = selectRange();
                    if (!initial) {
                        // A successful poll above a fully scanned compact tip
                        // has no new page to stage. Never synthesize coverage.
                        const tip = (await history.snapshot()).compactTip;
                        if (
                            !settings.reset &&
                            settings.fromBlock === undefined &&
                            settings.toBlock === undefined &&
                            tip?.number === target &&
                            base.discoveryThrough?.hash === tip.hash
                        )
                            break;
                        throw error;
                    }
                }
            }
        } else
            await history.synchronize({
                ...stagingOptions,
                fromBlock: history.source === "compact" ? target : target + 1n,
                toBlock: target,
            });
        // A forward stream can continue beyond its first page, but its final
        // height is unknown until decryption drains the remaining cursor.
        const effective =
            history.source === "compact" && staged && initial?.toBlock === target
                ? staged.page.block.number
                : target;
        scanThrough = initial?.direction === "forward" || initial?.joined ? target : effective;
        block = await options.chainReader!.getBlock(effective);
        if (block.number !== effective) throw Error("Wrong wallet refresh anchor");
    }
    let state: "pending" | "applying" | "applied" = "pending",
        attempted = false;
    return {
        block: structuredClone(block),
        async decrypt(decryptor) {
            if (state !== "pending") throw Error("wallet refresh already applying or applied");
            state = "applying";
            try {
                if (
                    !attempted &&
                    (await options.store!.readSnapshot(scope)).revision !== base.revision
                )
                    throw Error("wallet changed during refresh; prepare again");
                attempted = true;
                const result = await scanAccount(
                    history,
                    options,
                    scope,
                    decryptor,
                    {
                        ...settings,
                        toBlock: scanThrough ?? block.number,
                    },
                    staged
                );
                staged = undefined;
                state = "applied";
                return result;
            } catch (error) {
                // A failed attempt may have consumed the stream. Resume from the
                // committed private ranges and retained pages on retry.
                if (history.source === "compact") staged = undefined;
                state = "pending";
                throw error;
            }
        },
    };
}
