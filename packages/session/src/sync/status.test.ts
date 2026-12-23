import { expect, it } from "vitest";
import { scanStatus, fundsStatus } from "./status";
import { initialState } from "../storage/store";
const word = (n: bigint) => `0x${n.toString(16).padStart(64, "0")}` as const;
const scope = {
    namespace: "status",
    chainId: 97n,
    protocolAddress: `0x${"11".repeat(20)}` as const,
    ownerAddress: `0x${"22".repeat(20)}` as const,
};
const publicScope = {
    chainId: 97n,
    protocolAddress: scope.protocolAddress,
    runtimeCodeHash: word(1n),
    deploymentBlock: 100n,
};
const block = (number: bigint) => ({
    number,
    hash: word(number),
    parentHash: word(number - 1n),
    timestamp: number,
});
it("separates maximum scan height, contiguous coverage, recovery progress and spendability", () => {
    const state = initialState(scope);
    state.discoveryThrough = block(300n);
    state.discoveryRanges = [
        { fromBlock: 100n, block: block(300n) },
        { fromBlock: 900n, block: block(1000n) },
    ];
    state.recoveryBoundary = 900n;
    state.notes[word(1n)] = {
        note: {
            chainId: 97n,
            protocolAddress: BigInt(scope.protocolAddress),
            ownerAddress: scope.ownerAddress,
            tokenAddress: 3n,
            amount: 70n,
            nonce: 1n,
        },
        commitment: word(1n),
        treeId: 1n,
        leafIndex: 0,
        blockNumber: 900n,
        blockHash: word(900n),
        spent: "unspent",
        checkedThrough: block(1000n),
    };
    const status = scanStatus(
        state,
        {
            schemaVersion: 1,
            scopeKey: "test",
            generation: 1,
            revision: 1,
            pages: [],
            knownHead: block(1000n),
            indexedHead: block(1000n),
        },
        publicScope
    );
    expect(status).toMatchObject({
        maxScannedHeight: 1000n,
        fullyScannedHeight: 300n,
        isSynced: false,
        unscannedRanges: [{ fromBlock: 301n, toBlock: 899n }],
    });
    expect(status.progress?.recent.complete).toBe(true);
    expect(status.progress?.recovery.scannedBlocks).toBe(201n);
    expect(fundsStatus(state, "0x0000000000000000000000000000000000000003")).toMatchObject({
        spendableKnown: 70n,
        areFundsSpendable: true,
    });
    const token = "0x0000000000000000000000000000000000000003";
    state.publicHistoryGeneration = 1;
    state.compactRebuildCheckpoint = block(1000n);
    expect(fundsStatus(state, token, block(1000n), 1)).toMatchObject({
        invalidated: true,
        areFundsSpendable: false,
        spendableKnown: 0n,
    });
    delete state.compactRebuildCheckpoint;
    expect(fundsStatus(state, token, block(1000n), 2).areFundsSpendable).toBe(false);
    expect(fundsStatus(state, token, block(1000n), 1).areFundsSpendable).toBe(true);
    state.reservations[word(1n)] = "operation";
    expect(fundsStatus(state, "0x0000000000000000000000000000000000000003").areFundsSpendable).toBe(
        false
    );
});

it("separates complete coverage from unresolved assets and handles empty progress denominators", () => {
    const state = initialState(scope);
    state.discoveryThrough = block(100n);
    state.discoveryRanges = [{ fromBlock: 100n, block: block(100n) }];
    state.recoveryBoundary = 101n;
    state.unresolvedDeliveryCount = 1;
    const status = scanStatus(
        state,
        {
            schemaVersion: 1,
            scopeKey: "test",
            generation: 1,
            revision: 1,
            pages: [],
            knownHead: block(100n),
            indexedHead: block(100n),
        },
        publicScope
    );
    expect(status.isSynced).toBe(true);
    expect(status).not.toHaveProperty("finalizedHeight");
    expect(status.assetCompleteness).toBe("unknown");
    expect(status.progress?.recent).toMatchObject({ totalBlocks: 0n, ratio: null, complete: true });
    state.invalidated = "reorg";
    expect(
        scanStatus(
            state,
            {
                schemaVersion: 1,
                scopeKey: "test",
                generation: 2,
                revision: 2,
                pages: [],
                knownHead: block(100n),
                indexedHead: block(100n),
            },
            publicScope
        )
    ).toMatchObject({
        isSynced: false,
        fullyScannedHeight: null,
        maxScannedHeight: null,
        nextAction: "rebuild",
    });
});

it("schedules compact gaps through the index independently of finality and Credit recovery", () => {
    const state = initialState(scope);
    const history = {
        schemaVersion: 1 as const,
        scopeKey: "test",
        generation: 1,
        revision: 1,
        pages: [],
        knownHead: block(1200n),
        indexedHead: block(1100n),
        verifiedFinalized: block(1000n),
    };
    const compact = { ...publicScope, compact: true as const };
    const read = () => scanStatus(state, history, compact);
    state.discoveryThrough = block(300n);
    state.discoveryRanges = [
        { fromBlock: 100n, block: block(300n) },
        { fromBlock: 900n, block: block(950n) },
    ];
    state.recoveryBoundary = 900n;
    expect(read()).toMatchObject({
        chainHeight: 1200n,
        indexedHeight: 1100n,
        finalizedHeight: 1000n,
        nextAction: "update-head",
        isSynced: false,
        scanComplete: false,
        suggestedScanRanges: [
            { fromBlock: 951n, toBlock: 1100n, direction: "forward" },
            { fromBlock: 301n, toBlock: 899n, direction: "backward" },
        ],
    });
    state.discoveryRanges[1]!.block = block(1000n);
    expect(read()).toMatchObject({
        nextAction: "update-head",
        isSynced: false,
        unscannedRanges: [
            { fromBlock: 301n, toBlock: 899n },
            { fromBlock: 1001n, toBlock: 1100n },
        ],
    });
    state.discoveryRanges[1]!.block = block(1100n);
    expect(read()).toMatchObject({
        nextAction: "recover-history",
        isSynced: false,
        unscannedRanges: [{ fromBlock: 301n, toBlock: 899n }],
        progress: {
            recent: { complete: true, ratio: 1, totalBlocks: 201n },
            recovery: { complete: false, scannedBlocks: 201n },
            overall: { complete: false, totalBlocks: 1001n, scannedBlocks: 402n },
        },
    });
    state.discoveryThrough = block(1100n);
    expect(read().scanComplete).toBe(false);
    state.discoveryRanges = [{ fromBlock: 100n, block: block(1100n) }];
    state.creditReplayFrom = 400n;
    expect(read()).toMatchObject({
        nextAction: "recover-credit",
        isSynced: false,
        scanComplete: true,
        creditRecoveryPending: true,
        suggestedScanRanges: [],
        unscannedRanges: [],
    });
    delete state.creditReplayFrom;
    expect(read()).toMatchObject({ nextAction: "none", isSynced: true });
    const { indexedHead: _head, ...unknown } = history;
    expect(scanStatus(state, { ...unknown, through: block(1100n) }, compact)).toMatchObject({
        nextAction: "discover-head",
        isSynced: false,
        indexedHeight: null,
    });
    state.discoveryRanges[0]!.block = block(1000n);
    state.discoveryRanges.push({ fromBlock: 1050n, block: block(1100n) });
    expect(read()).toMatchObject({
        finalizedHeight: 1000n,
        isSynced: false,
        nextAction: "recover-history",
        unscannedRanges: [{ fromBlock: 1001n, toBlock: 1049n }],
    });
    state.discoveryRanges.pop();
    state.discoveryRanges[0]!.block = block(1100n);
    state.discoveryThrough.hash = word(555n);
    expect(read().isSynced).toBe(false);
    state.publicHistoryGeneration = 2;
    expect(read()).toMatchObject({ invalidated: true, nextAction: "rebuild", isSynced: false });
    state.publicHistoryGeneration = 1;
    state.compactRebuildCheckpoint = block(1000n);
    state.discoveryThrough = block(1100n);
    expect(read()).toMatchObject({
        invalidated: true,
        isSynced: false,
        scanComplete: false,
        finalizedHeight: null,
        unscannedRanges: [{ fromBlock: 100n, toBlock: 1100n }],
    });
});

it("plans compact windows consistently on first scan, catch-up, backfill and rebuild", () => {
    for (const h of [109n, 1099n, 1000100n, 6000100n]) {
        const newest = h < 1000100n ? 100n : h - 999999n;
        const cases: [[bigint, bigint][], bigint, [bigint, bigint, string][]][] = [
            [[], newest, [[100n, h, "backward"]]],
            [[[100n, 100n]], 101n, [[101n, h, "forward"]]],
            [
                [
                    [100n, 102n],
                    [h, h],
                ],
                newest > 103n ? newest - 1n : 103n,
                [[103n, h - 1n, "backward"]],
            ],
            [[[h, h]], newest > 100n ? newest - 1n : 100n, [[100n, h - 1n, "backward"]]],
            [[[100n, h]], h + 1n, []],
            [
                [
                    [100n, 105n],
                    [107n, 108n],
                ],
                109n,
                [
                    [109n, h, "forward"],
                    [106n, 106n, "backward"],
                ],
            ],
            [
                [
                    [100n, 104n],
                    [106n, h],
                ],
                105n,
                [[105n, 105n, "backward"]],
            ],
            [[[103n, h]], 100n, [[100n, 102n, "backward"]]],
        ];
        for (const [coverage, start, suggestions] of cases) {
            for (const rebuild of [false, true])
                for (const saved of [false, true]) {
                    const state = initialState(scope);
                    if (rebuild) state.invalidated = "reorg";
                    if (saved) state.recoveryBoundary = 106n;
                    state.discoveryRanges = coverage.map(([fromBlock, end]) => ({
                        fromBlock,
                        block: block(end),
                    }));
                    if (coverage[0]?.[0] === 100n) state.discoveryThrough = block(coverage[0][1]);
                    const status = scanStatus(
                        state,
                        {
                            schemaVersion: 1,
                            scopeKey: "test",
                            generation: 0,
                            revision: 0,
                            pages: [],
                            indexedHead: block(h),
                            knownHead: block(h + 20n),
                        },
                        { ...publicScope, compact: true }
                    );
                    const expected = rebuild ? cases[0]![2] : suggestions;
                    expect(status.recoveryBoundary).toBe(rebuild ? newest : saved ? 106n : start);
                    expect(
                        status.suggestedScanRanges.map((r) => [r.fromBlock, r.toBlock, r.direction])
                    ).toEqual(expected);
                    expect(status.isSynced).toBe(expected.length === 0);
                    const { recent, recovery, overall } = status.progress!;
                    expect(recent.totalBlocks + recovery.totalBlocks).toBe(h - 99n);
                    expect(recent.scannedBlocks + recovery.scannedBlocks).toBe(
                        overall.scannedBlocks
                    );
                }
        }
    }
});
