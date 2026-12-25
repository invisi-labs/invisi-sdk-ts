# @invisi-labs/session

Managed wallet state for browsers, merchants and services. The package depends on the stateless `@invisi-labs/sdk` and adds inventory, selection, reservations, history, canonical updates and recoverable operations.

```ts
import { Invisi, Wallet } from "@invisi-labs/sdk";
import { WalletSession } from "@invisi-labs/session";
import { MemoryWalletStore } from "@invisi-labs/session/memory";

const invisi = new Invisi({ provider, protocolRpc, prover });
const wallet = Wallet.fromAddress(receivingAddress);
const session = await WalletSession.connect({
    invisi,
    wallet,
    protocol,
    store: new MemoryWalletStore(),
});
const pending = await session.refresh({ onProgress: console.log });
await pending.decrypt(decryptor); // App-supplied DeliveryDecryptor
const balance = await session.balance(tokenAddress);
```

Memory storage is explicitly ephemeral. Persistent hosts import `@invisi-labs/session/indexeddb` or `@invisi-labs/session/sqlite` and supply an `EncryptedWalletCodec` with their own encryption key and database connection. Adapters do not choose keys or open an application database implicitly.

`new WalletSession(...)` constructs a lazy handle. Its asynchronous methods validate the configured deployment, using an authenticated preparation snapshot when available and live infrastructure otherwise. `WalletSession.connect(...)` performs the same validation immediately; a retained snapshot permits offline reopening. Both accept shared infrastructure through `invisi`; the session alone receives store, namespace, signer, fundingSigner and coinSelector capabilities.

`Operation` owns persisted lifecycle and recovery. `PreparedTransaction` remains in `@invisi-labs/sdk` for callers that supply notes explicitly and own their state. Either can export calldata for an external ethers signer. Session sending is a thin delegation to its optional ethers signer.

The SDK keeps ordinary Note inventory and deferred Credit states separate. Credit creation/update charge only an optional owner-wallet fee; draw receipts and usage are gross, while the ordinary recipient Note receives gross minus fee. Public revocation uses its grant reference and owner EIP712/ERC1271 authorization without a prover.


Private Noir wallet authorization signatures and witnesses are not persisted. Public funding/revocation signatures embedded in final calldata may remain in the encrypted operation journal so recovery can reconcile the exact request; this public authorization material is a separate persistence boundary.

Session owns no wallet transport. Native detection and authenticated decryption are explicitly injected. Detection receives a batch containing owner, chain, protocol, token, output commitment, role, clue and ciphertext. Its response echoes the owner and returns one `candidate`, `not-recipient` or `unresolved` result per item. Detection private keys remain in the App. Decryption receives the same context (ciphertext is its first argument) and returns authenticated plaintext bytes, explicit `null` for a known nonrecipient, or `{ status: "authentication-failed" }` when AEAD cannot distinguish a wrong key from damaged ciphertext. SDK validation binds plaintext to owner, token, deployment, commitment and Credit receiving keys.

Ambiguous candidates are persisted in the encrypted account store and retried with `session.retryUnresolved(decryptor)`. Scanning continues, but `session.getScanStatus().assetCompleteness` remains `unknown` and available balances are unknown. Locked wallets, cancellation, expired sessions, wrong accounts and invalid authenticated plaintext reject the batch. A failed batch does not advance its account cursor; earlier committed batches remain. The App must not translate generic exceptions into nonrecipient results. No unlocking, private key storage or App bridge lives in the SDK.

### Shared public history

Reuse the existing atomic Store adapters for a deployment-wide public cache and separate account records. SQLite uses a separate `invisi_public_history` table in the host-owned database; IndexedDB uses a separate database. Neither needs an account key. The encrypted `WalletStore` still owns each account's inventory, unresolved candidates, reservations and operations.

```ts
import { PublicHistory, WalletSession } from "@invisi-labs/session";
import { SQLitePublicHistoryStore, SQLiteWalletStore } from "@invisi-labs/session/sqlite";

const history = new PublicHistory({
    store: new SQLitePublicHistoryStore(database),
    protocol,
    reader: chainReader,
    protocolRpc,
});
const store = new SQLiteWalletStore(database, accountCodec);
const a = new WalletSession({ invisi, protocol, wallet: walletA, store, publicHistory: history });
const b = new WalletSession({ invisi, protocol, wallet: walletB, store, publicHistory: history });

await a.synchronizeHistory({ onProgress: console.log }); // No account keys or decryption.
await a.scanHistory(decryptorA, { onProgress: console.log });
await b.scanHistory(decryptorB, { offline: true }); // Same public pages; independent account cursor.
console.log(await b.getScanStatus());
await b.refreshState(); // Known nullifiers, Credit revocation and in-flight operations, without decryption.
```

A shared encrypted Store/codec can isolate accounts by scope; hosts using different encryption keys can inject separate private Stores while sharing the same `PublicHistory`. Public cache keys bind chain, protocol address, runtime code hash and deployment block. Account keys additionally bind namespace and owner.

| Entry point | Responsibility |
| --- | --- |
| `synchronizeHistory({ fromBlock?, toBlock?, pageSize?, signal?, onProgress? })` | Verify and commit public event or receipt pages, including empty ranges. |
| `scanHistory(decryptor, { offline?, reset?, fromBlock?, toBlock?, signal?, onProgress? })` | Read retained public pages and atomically commit each private batch with its independent contiguous cursor. |
| `refreshState()` | Refresh known assets and in-flight operations at the known primary-chain head; does not claim unscanned history was processed. |
| `retryUnresolved(decryptor)` | Retry retained ambiguous candidates without moving discovery coverage. |
| `getScanStatus()` | Public/account committed checkpoints, unresolved count and asset completeness relative to the public checkpoint. |
| `refresh(range).then(pending => pending.decrypt(decryptor))` | Convenient public synchronization followed by the same per-batch private scan. |

Public pages default to 100 blocks, maximum 256. In compact mode this limit counts only event-bearing heights. Up to two additional headers identify empty interval boundaries. Extremely dense pages may require a smaller page size or larger retention budget. Pages, rather than an entire historical scan, are held in memory. Progress distinguishes processing from committed checkpoints. Account cursors advance only across contiguous covered ranges, including empty ones. An empty range skips decryption but still refreshes known state unless offline or explicitly disabled. Offline scans never refresh spent status; newly recovered assets remain unknown until online refresh.

Sessions sharing one `PublicHistoryStore` instance serialize public tasks and reuse completed overlapping ranges. Cancelling a compact scan aborts that cursor stream. Other queued subscribers can resume from committed intervals. Share the instance per deployment; independently opened processes/tabs use storage CAS for consistency but do not coalesce network requests. Without an injected persistent cache, sessions sharing the same `Invisi` receive an ephemeral shared cache.

Synchronization checks canonical anchors. On a fork, public generation changes, orphan coverage is removed, and each account is fenced on its next read/scan. Rebuild with `scanHistory(decryptor, { reset: true })`; uncertain/externalized operations remain available for reconciliation. The reset must start at the deployment block for a complete rebuild. `history.pruneBefore(block)` evicts whole old pages while retaining the historical public checkpoint: offline rescanning evicted ranges fails explicitly. Re-download them with `synchronizeHistory({ fromBlock, toBlock })` before scanning or retrying. Missing/corrupt cached page data is re-fetched by explicit synchronization of that range.

The cache trusts the host storage's integrity; its digest detects accidental corruption, not a malicious host rewriting both metadata and pages. The indexer can omit transactions in either discovery mode. An independent Chain RPC can authenticate receipt bytes and block identities for the candidates that the indexer returns.

### Choosing a history source

To keep payment checks independent, give `PublicHistory` the pinned `TrustedProvider` and the same publisher’s `client.withReader(reader)`. Keep the wallet’s independent transaction reader and RPC on `Invisi`. Online compact scans with `inventoryOnly: true` can group path and nullifier reads at the trusted publisher. This reveals their association to that publisher. A state-only refresh before payment still uses the transaction reader.

Use `await session.previewTransferFee(options)` or `await session.previewShieldFee(options)` with the corresponding preparation options. The result contains `gas`, a quote-only `intent`, `deadline` and optional `proofCapacity`. A preview can reuse verified paths in memory and recheck selected roots and nullifiers. It never writes a wallet operation, reserves inputs or advances coverage. Always prepare the actual payment separately with `prepareTransfer` or `prepareShield`.

A session using a pinned `TrustedProvider` and the same `ProtocolRpcClient` automatically uses compact discovery on Protocol RPC v1.4.0. Independent readers retain receipt-based discovery. To select a source explicitly, including with a wrapped reader, pass a shared history to the session.

```ts
const publicHistory = new PublicHistory({
    store: publicStore,
    reader: chainReader,
    protocol,
    protocolRpc: client.withReader(chainReader),
    source: "compact",
});
const session = new WalletSession({ invisi, wallet, protocol, store, publicHistory });
await (await session.refresh()).decrypt(decryptor);
const { unscannedRanges } = await session.getScanStatus();
```

Compact discovery trusts the indexer's public event metadata. It checks canonical headers for changed heights and range boundaries, matches deliveries to insertions, and stores sparse public pages without receipts or preverified positions. The account scan authenticates local plaintext, recomputes commitments and verifies membership for recovered Notes and Credits before updating inventory. It checks consumption and grant status through the configured chain reader. A trusted publisher remains the source of chain facts when using `TrustedProvider`. An offline compact scan that needs an uncached membership proof or slice boundary stops until it can run online.

Compact requests span up to 1,000,000 heights. `synchronizeHistory` accepts `direction: "forward" | "backward"` and an optional exact `blockHash` for `toBlock`. Automatic scans request up to the lower of the current index and chain heads. An automatic request may be shortened when the serving index lags. Only completed intervals count toward discovery. Discovery and membership verification can use different heights. Historical inputs use roots accepted at the canonical observation block without counting newer heights as discovered.

The wallet stores the highest authenticated index target and its hash independently of public page retention. Each new target is bounded by the readable chain head. A lagging replica can shorten a request while the previous target and its gaps remain visible. A confirmed fork that replaces the target allows a lower one. Each poll uses a single status snapshot for planning. The service's native finalized claim must match the selected reader's canonical header. An independent reader must also authorize the claim with its own native finalized tag. The wallet retains a rollback checkpoint at the lower of this verified height and the index. Missing finality leaves the last verified checkpoint in place. A completed event page, cached tip or payment receipt alone never establishes native finality.

With chain tip 120, index 118, finality 115 and wallet coverage of 100–108 and 111–115, scan 116–118 first and recover 109–110 next. The last three heights are reversible. Once both intervals and any Credit replay finish, `isSynced` is true through 118. Keep polling with `refresh()` or online `scanHistory()` even when `nextAction` is `"none"`. An explicit range entirely above the index reports pending indexing.

Before advancing finality, the SDK checks the previous checkpoint and historical anchors. A conflicting finalized hash stops the scan. A fork above it triggers recovery from the previous checkpoint. Without that checkpoint, recovery uses a matching retained canonical header or starts at deployment. Retained coverage below the fork preserves its gaps. Each wallet retains its own authenticated checkpoint even if the public cache is replaced or other accounts advance finality. Without a trustworthy common anchor, an account replays from deployment. The wallet removes orphaned deliveries, drops stale preparation and spent observations, refreshes known inputs and replays Credit transitions in order. Affected archived inputs and externalized journals return to the active set before the wallet becomes usable again. Submitted, exported, uncertain and worker-owned payments keep their identities and reservations. Local prepared drafts survive if their preparation and inputs predate the rollback. Affected unexported drafts with no worker or submission are abandoned and release only their own reservations. A transient reader failure or lag alone never triggers a rewind.

Cache generations are local to each public store. When a cache is replaced, the wallet checks shared block hashes and adjacent parent hashes. Offline appends require a matching boundary. If it is missing, run an online scan to verify the previous endpoint. An account with prior coverage retains a newly verified target even if the selected range is still pending or the first compact query after receipt discovery returns no page.

After an offline rebuild without a comparable checkpoint, the wallet keeps the previous branch identity and blocks spending until an online scan checks it. A lost broadcaster acknowledgement can be retried with the frozen request on the same branch. On a fork, reconcile the original payment. A shared input stays reserved until all outstanding claims on it are resolved.

When a continuation cursor expires, the SDK rechecks the highest complete anchor if present, discards unfinished fragments and resumes from the outstanding interval. Each stream permits two automatic restarts. A changed anchor, persistent cursor failure or another RPC error stops the stream. A later run uses committed ranges. Only read queries are repeated. Payment operations and their input reservations remain in the wallet journal.

Set `source: "receipts"` to use the existing receipt audit, including on older servers. Compact and receipt caches use distinct keys. Switching a wallet from compact discovery to receipt auditing requires an online rebuild with `reset: true` from deployment. The rebuild checks the wallet’s existing finalized checkpoint and preserves outstanding payment claims.

Authorization uses `operation.exportWalletAuthorization()`, ethers `signTypedData()` and `operation.withWalletSignature(signature)`. Native request/response envelopes are unnecessary.

The App decryptor must authenticate the ciphertext (including the AEAD tag) before returning plaintext. Commitment checks validate financial contents; they do not independently authenticate opaque memo bytes.

### Managed Credit examples

See [the Credit walkthrough](../../examples/README.md#managed-credit-walkthrough) for four flat SQLite-backed Session mains: create, batch draw across different payers, update remaining quota, and proofless owner revocation. All use the same public Wallet and explicitly injected App decryptor as Note payments. Example 4 recovers both Note and Credit operations with the original account and encrypted store. Credit authority and reservations stay separate from ordinary Note balances; successful draws issue ordinary recipient Notes.

### Long-running histories

The public cache defaults to **128 MiB of retained page payloads, 4,096 page references and 8 MiB per page**. The directory therefore stays bounded as the chain ages. Eviction removes the lowest block ranges first, preserving the newest chain data. Historical backfills that fall outside the retained window are handed directly to the active scan as one bounded page; they do not displace newer cached ranges. These are application-configurable limits, not a guarantee of total process RSS or database file size. SQLite can reuse deleted space without shrinking its file; the host owns database maintenance.

```ts
const publicStore = new SQLitePublicHistoryStore(database, {
    retention: { maxBytes: 128 * 1024 * 1024, maxPages: 4096, maxPageBytes: 8 * 1024 * 1024 },
});
const privateStore = new SQLiteWalletStore(database, accountCodec, { recentRecords: 128 });
```

`refresh()` stages the first bounded recent page. `fromBlock` is an optional lower recovery bound (default deployment), and `toBlock` fixes this run's indexed target. `pending.decrypt(decryptor)` then interleaves missing-page downloads, account scanning and batch commits. It does not download an entire old chain only to evict it before scanning. Online `scanHistory` re-fetches missing ranges; offline scans fail explicitly when retained coverage is missing. A separate `synchronizeHistory` call can still prefetch a range, but data beyond the cache budget is evicted normally.

During forward compact recovery, `pending.block` describes the staged public page. Use the `block` returned by a successful `decrypt()` or `scanHistory()` to resume discovery at the next height. This is the end of contiguous account coverage within the requested interval. For example, when scanning 14–16 with coverage through 15, resume at 16. Use `getScanStatus()` to find any older gaps.

An explicit online `scanHistory()` interval from `H + 1` to `H` refreshes known state at H without discovery. This convention requires state refresh and excludes resets. Its returned block identifies the observation height. Keep the previous discovery checkpoint.

The built-in Memory, SQLite and IndexedDB wallet adapters use encrypted per-record rows plus small encrypted checkpoint metadata. Only changed rows, encrypted locators and metadata are written, atomically under the account revision. Active row counts and ciphertext digests bind the inventory to that metadata: missing or replayed rows fail instead of appearing as an empty wallet. Existing single-blob wallet data migrates on the next successful write; a failed migration leaves the previous blob intact. Custom codecs must losslessly preserve storage metadata; the SDK checks the round trip before publishing changed rows or checkpoints. Custom atomic adapters retain their blob layout until they implement `readPage` and `compareAndSwapBatch`; paging APIs fail explicitly if those capabilities are absent. An already migrated wallet cannot be opened through a blob-only adapter.

Ordinary account snapshots contain active inventory and the latest **128 terminal records per collection** by default. Older spent Note/Credit records and completed operations move to encrypted archive rows. Reserved assets and their operation journals, unresolved candidates, nonterminal operations and potentially broadcast failed/expired operations stay active. Archive rows are not deleted. This bounds the impact of completed history; live assets, unresolved candidates and pending operations can still grow and must not be silently discarded.

Use bounded history queries in App/Web screens:

```ts
const page = await session.getHistoryPage({ direction: "incoming", limit: 50 });
console.log(page.items); // entry, archived, canonical
if (page.nextCursor) {
    console.log(await session.getHistoryPage({ direction: "incoming", limit: 50, cursor: page.nextCursor }));
}
```

`direction: "outgoing"` pages operation history. Optional token filtering applies to the selected page; a filtered page can be empty and still have a continuation cursor. Cursors bind account, record kind and revision; if the wallet changes, restart pagination instead of silently skipping or duplicating entries. `getHistory()` remains an explicit full-history compatibility view and can allocate the entire result; use `getHistoryPage()` for normal screens. `getScanStatus()` reads small metadata without loading inventory.

After compact discovery, `getRecoveredSpends({ tokenAddress })` reads active and archived records to reconstruct outgoing wallet movements. `getHistory()` also includes `recoveredSpends`. Match the revision when combining paged reads. Prefer local outgoing entries for the same transaction hash and token, and exclude `ownedOutputs` from incoming payment totals. These records have no signing or submission authority and cannot identify private recipients. `amounts.payment` includes public withdrawals and excludes fees and wallet returns. Leave the principal unknown when `amounts` is absent.

Older wallets may report `repairFrom` after discovery catches up. Call `await session.recoverSpendHistory({ signal })` for one bounded page, then pass the returned height as `fromBlock` on each subsequent call until the result is `undefined`. Repair checks the canonical discovery checkpoint and updates the private display index without changing account coverage or the operation journal.

Raw store users can call `readRecords(scope, { kind, limit, cursor })` for Notes, Credits, operations, reservations or unresolved candidates. Rows use an encrypted per-wallet index secret and discovery sequence, rather than public commitments or block heights, for routing. Pages follow discovery order (newly discovered first); the full compatibility view sorts by chain height. Routing still reveals row counts, categories and storage order to the database host.

After a compact rollback, stable archived records checked through the common ancestor follow the new generation. Rows awaiting canonical reconciliation appear as `canonical: "unknown"`. Archiving alone never establishes chain finality. Before rebuilding balances after a fork, affected externalized operation journals are restored in bounded batches and their input reservations are reinstated. The wallet stays invalidated until this restoration completes. Compact rollback removes deliveries and unresolved candidates from the orphaned tail. It preserves in-flight records. Account database lifecycle, export and deliberate deletion belong to the host.


Capacity illustration (current tagged storage encoding, 100 blocks/page, fixed-vector single-output Shield with its Note ciphertext and FMD clue; simulated receipts, not measured network traffic). The 128 MiB budget applies per chain/protocol deployment and excludes the private wallet database and page-directory overhead.

| Shield transactions per 100-block page | Encoded page bytes | Approximate retained blocks | Approximate retained transactions |
| --- | ---: | ---: | ---: |
| 0 | 26,521 | 409,600 | 0 |
| 1 | 31,224 | 409,600 | 4,096 |
| 10 | 73,578 | 182,400 | 18,240 |
| 100 | 497,388 | 26,900 | 26,900 |
| 1,000 | 4,738,188 | 2,800 | 28,000 |

Each transaction adds approximately 4.6 KiB in this fixture. Multi-output transactions, payloads and batch Credit operations differ; these counts are illustrative, not guaranteed capacity. Whole-page eviction and the page-count ceiling also constrain retention.


### Prioritized recovery and wallet status

An existing cached window is extended from its high end to the current indexed head before older gaps are scanned backwards towards deployment. An empty cache starts with a bounded recent page. Public validated coverage and per-account scanned coverage are persisted separately from retained pages, so cache eviction and restart do not erase completed coverage or falsely fill gaps. Explicit `synchronizeHistory({ fromBlock, toBlock })` remains a forward range request; omit `fromBlock` for prioritized public recovery.

Newly discovered Notes are checked for consumption against the known primary-chain head, even if the indexing service is behind it. Historical recovery therefore does not temporarily expose old spent Notes as usable. Credit successors have causal dependencies: private parents remain available while a bounded chronological Credit-only pass repairs successor states. That pass has its own persisted cursor, required target and revision; cancellation or an older snapshot request cannot discard remaining work. Retrying an unresolved Credit parent also schedules its successor recovery. Offline scans keep this work pending rather than claiming it completed.

```ts
const pending = await session.refresh({
    onProgress: (progress) => console.log(progress.phase, progress.direction, progress.target),
});
await pending.decrypt(decryptor);
console.log(await session.getScanStatus());
console.log(await session.getFundsStatus(tokenAddress));
```

| Fact / interface | Meaning |
| --- | --- |
| `recoveryStartHeight` | Protocol deployment height; no inference from the first transaction. |
| `chainHeight` / `indexedHeight` | Last observed primary-chain tip and independently checked indexer tip; unavailable data stays null. |
| `finalizedHeight` | Compact mode only. Last verified native finalized checkpoint bounded by the index, or null until established. |
| `maxScannedHeight` | Highest account-scanned block; gaps below it are allowed. |
| `fullyScannedHeight` | Contiguous account scan coverage starting at deployment. |
| `unscannedRanges` / `suggestedScanRanges` | Remaining intervals and recommended head-first/backward scheduling. Compact scans plan through the verified index, including its reversible tail. |
| `recoveryBoundary` | Persisted split between recent catch-up and older recovery; not the first payment height. |
| `progress.recent` / `progress.recovery` / `progress.overall` | Completed and total blocks through the current discovery target. Empty intervals have a null ratio and complete true. |
| `scanComplete` | Contiguous canonical account discovery reaches the verified compact index head, or the known chain tip in receipt mode. |
| `isSynced` | `scanComplete` plus completion of causal Credit recovery. Unresolved authentication candidates are reported independently. |
| `assetCompleteness` / `unresolvedCount` | Whether unresolved authentication ambiguity still prevents claiming a complete inventory. |
| `getFundsStatus(token).areFundsSpendable` | At least one known, unreserved Note has a verified unspent observation matching the known head. Independent of historical completeness. |

A fresh compact scan starts at the newest missing height and works backward. With existing coverage, it first scans any new tail forward, then fills the remaining gaps from newest to oldest. Suggestions describe entire gaps. Until the first page commits, recent progress uses the first planned RPC window of up to 1,000,000 heights. The first committed page sets the actual boundary. Earlier gaps remain in historical recovery. A verified rollback discards the boundary when no stable checkpoint survives, or clips it to the start of the affected suffix.

For example, scanning 100–300 and 900–1,000 yields max height 1,000, fully scanned height 300 and a missing interval 301–899. A known unspent Note from 950 can still fund a payment; `isSynced` remains false. Reserved, stale, unknown or invalidated inputs are excluded from spendable funds. Preparation still independently validates membership, consumption, fees and authorization; the status is not a promise that a future transaction succeeds.

Use `onProgress` for processing/committed page events and directions (`forward`, `backward`, `credit-recovery`); use `session.subscribe` for local wallet commits and re-read the status/funds interfaces. The host owns foreground/background scheduling, cancellation and UI text. Each call has a fixed target snapshot; a host can cancel historical recovery at a committed batch and start a new catch-up without losing completed ranges. Receipt mode waits for the indexer to catch the known chain tip. Compact discovery can finish at the index while the chain advances.

The API distinction follows the ideas in [Zcash WalletRead](https://zcash.github.io/librustzcash/rustdoc/latest/zcash_client_backend/data_api/trait.WalletRead.html) and [Android Synchronizer](https://github.com/zcash/zcash-android-wallet-sdk/blob/main/sdk-lib/src/main/java/cash/z/ecc/android/sdk/Synchronizer.kt); the counters here describe Invisi block coverage and Credit recovery.

## Local gas estimation

Call `operation.estimateGas()` immediately after preparation, before signing, proving or approval. This read-only local calculation uses transaction structure and benchmark medians; it needs no RPC or provider and does not export or externalize the operation.

```ts
const operation = await session.prepareTransfer({ tokenAddress, outputs });
const estimate = operation.estimateGas();
if (estimate.available) console.log(estimate.gasUnits, estimate.conditions);
else console.log(estimate.reason);
```

Measurement version/hash metadata is provenance only. Unsupported shapes return `available:false` and `reason:"shape-not-covered"` with no gas count. Estimates are approximate, not guaranteed gas limits or monetary fees; the App owns live fee pricing, approval, final simulation and safety margins. Sending through `session.sendTransaction` requires a positive `gasLimit` supplied by the host, preventing implicit ethers estimation.

Preparation and signing performance: read-only signing freshness checks no longer commit a wallet revision. Store instances keep a bounded decoded-record LRU (512 entries, 8 MiB of ciphertext-weighted data), keyed by storage key, revision and SHA-256 of the ciphertext. Backend revision/integrity checks and CAS writes remain authoritative; modified or failed ciphertext is never accepted from an older cache entry. Every returned state is independently cloned. The cache is never persisted. Scope a store instance to its unlocked wallet lifetime and discard it on lock/logout; keep host lifecycle/permission guards in place. Optional short-lived public-read reuse during quotation is automatic and does not change the preparation API.


For managed operations, `session.sendTransaction(operation)` records a pending attempt and rechecks the operation, input reservations, branch and network before calling the injected ethers signer. If the SDK stops before handing over the call, a still-current operation can return to `ready`. A conflicting branch requires reconciliation. After handoff, a lost signer response leaves the operation `uncertain`. Resume and reconcile the original operation before preparing another payment. The signer controls signing and network submission after handoff.

### Cached and offline preparation

By default, online `refresh().decrypt(...)`, `scanHistory(...)` and `refreshState()` retain a canonically verified preparation snapshot with encrypted wallet metadata. It includes known unspent Note/Credit authentication paths, pinned roots, deployment/token code, observed consumption/revocation state and Credit allocation. Capture is fenced against concurrent inventory changes and public-history generations. Normal sync authentication paths and exact-anchor consumption/revocation reads are reused rather than fetched again. Later refreshes retain immutable paths only while their roots remain accepted at the new canonical anchor; expired roots trigger fresh authenticated paths. Transient public capture is bounded and never added to public-history storage; encrypted snapshots contain only the account’s selected unspent inventory. Offline scans do not create fresh observations.

Use `await session.refreshState({ inventoryOnly: true })` for an inventory refresh without transaction prewarming. This still validates the deployment at the same fixed canonical block used for Note/Credit consumption and Credit revocation observations, and reconciles pending operations. When discovery targets an older indexed block, deployment validation follows the newer observation block and is shared across pages. It removes the previous preparation snapshot; later transaction preparation reads the selected assets online. The default full snapshot continues to support offline preparation. Missing authentication paths use bounded membership batches where the Protocol RPC provider supports them, while each leaf proof remains individually verified.

The deterministic performance regressions are runnable with `pnpm --filter @invisi-labs/session test -- state-refresh.benchmark.test.ts` and `pnpm --filter @invisi-labs/rpc test -- MembershipBatch.benchmark.test.ts`. They execute real refresh/proof validation against synthetic boundaries using a virtual clock: each ChainReader boundary call costs 2 ms and each indexed RPC/path request costs 5 ms. The refresh fixture models its vector `isSpent` read as one boundary call; built-in Ethers/Trusted readers perform per-nullifier RPC calls with at most four in flight. These are modeled network times, excluding cryptographic CPU time, rather than measured production latency. For 128 Notes, the refresh fixture uses a single-path provider: full prewarming makes 32 ChainReader boundary calls and 128 path requests (198 ms modeled), while inventory-only makes 10 ChainReader boundary calls and no path requests (18 ms modeled). Separately, batching 128 memberships reduces indexed requests from 384 to 130 and ChainReader boundary calls from 640 to 5, with modeled network time falling from 3,200 ms to 180 ms. Both benchmarks verify the returned inventory or proofs.

`prepareTransfer`, `prepareShield` and all four Credit preparations automatically reuse retained facts. With complete input data and full receiving addresses (or already resolved outputs), preparation, EOA authorization, local proving and calldata export work without network reads. Proof artifacts/CRS must already be available. Retain or configure the trusted deployment profile before reopening offline; `Protocol.fromRpc(...)` itself remains an online lookup. A missing cached fact automatically falls back to live preparation, so first-use tokens remain usable online. Default signature funding reads the payer’s current nonce once for each new operation. The other synchronized preparation data remains reusable. An explicit `funding.sigNonce`, including zero, enables offline preparation. Unknown tokens, short-address lookups and contract-wallet authorization may still require online data.

`operation.preview().submissionValidation === "required"` means the message was built from historical facts. The default deadline uses the later of the local construction time and cached block time, while `preparedAt` retains the genuine canonical anchor. Credit draw periods use construction time and are rechecked before sending. A changed history generation or observation cannot silently reuse an older snapshot.

`operation.exportTransaction()` can export this cached message offline; it does not certify that it can execute now. `session.sendTransaction(operation)` and Broadcaster submission automatically run the live gate. A host sending exported calldata directly with ethers must call `await operation.validateSubmission()` immediately before sending. The gate checks current deployment, expiry/period, funding nonce and signature, accepted roots, input consumption, Credit revocation/allocation, and token balance/allowance, then fences canonical blocks. Custom `ChainReader` implementations need `getTokenBalanceAllowance` for cached operations that debit public tokens; `EthersChainReader` supplies it. An ERC20 Permit may establish allowance during execution; balance is still checked. A rejected root or changed frozen statement may require new authorization and proof.

```ts
await (await session.refresh()).decrypt(decryptor); // Online: retains verified preparation facts.
const operation = await session.prepareTransfer({ tokenAddress, outputs }); // Local when covered.
const request = await operation.exportWalletAuthorization();
const signature = await signer.signTypedData(request.domain, request.types, request.message);
const ready = await (await operation.withWalletSignature(signature)).prove();
const call = await ready.exportTransaction(); // May run offline.
// Once online: send the operation to enforce live checks, or validate before a direct ethers send.
await session.sendTransaction(ready, { gasLimit });
```

### Explicit note collection

`await session.importNotes(inputs)` accepts the SDK's `NoteInput[]` openings. Import validates owner/deployment, amount, recomputed commitment, authenticated membership and current nullifiers, then commits with a revision fence. Owner hex casing does not change Note identity: lowercase, mixed-case and EIP-55 openings with the same 20 bytes import and spend identically. Preparation and recovery use copied canonical openings for signing and proving, while reimport and receipt reconciliation preserve existing stored openings. Reimport preserves spent state and operation reservations. It updates the known-state observation without advancing discovery coverage; imported notes do not establish that all wallet funds were discovered.

```ts
await session.importNotes([{ note, commitment, treeId, leafIndex }]);
const collection = await session.prepareCollection({
    tokenAddress,
    recipient,
    commitments: [commitment],
    // deadline: optional Unix seconds as bigint
});
const quoted = await broadcaster.quote(collection, {
    feeSource: "payout",
    maxFeeAmount: 1000n,
});
```

`CollectionPreparation` is exported from `@invisi-labs/session`. Collection reserves exactly the selected available notes and withdraws their entire sum, with no funding or private outputs. Payout fees are available only for a pure unfunded full withdrawal. Quotation deducts the fee from that frozen gross sum, requires a positive net withdrawal and owner authorization, and honors the caller's maximum fee. Requoting replaces the fee immutably; it never deducts it twice or adds notes. Authorize and prove the quoted operation through the normal operation lifecycle.

## Contributing

See the [contribution guidelines](../../README.md#contributing) for issues, pull requests, validation, and handling sensitive material.

## Preview storage performance

SQLite adapters may implement `SQLiteStatement.all` in addition to `get` and `run`. Page reads then use one bounded, ordered query with a keyset cursor; get-only drivers retain the existing fallback. Row authentication, root revision fences and input reservation checks remain enabled.

Managed broadcaster quotation retains one detached inventory for its fee iterations. Each preparation receives an independent copy, and the final transaction still checks the current operation generation, invalidation state and selected inputs. Inventory is not shared across separate quotes.

Run `node test-support/performance/measure-wallet-storage.cjs BASELINE_ROOT CANDIDATE_ROOT OUTPUT_JSON` after building both SDK checkouts to compare encrypted, real SQLite storage with 128 synthetic retained operations. The [recorded Node measurements](../../test-support/performance/wallet-storage-node-20261117.json) show snapshot median 8.8 to 5.8 ms and transaction median 18.5 to 13.6 ms. These are desktop storage measurements, not App end-to-end or Hermes latency claims.

### Confirmed Provenance reproof and public Credit revocation

`RecoveryService` adapters provide `submitSourceProof(data, sidecars)` alongside `evaluateTransaction`. `ProvenanceClient` implements both methods. Initial tracked preparation uses strict transaction preflight. After the host authenticates a confirmed transaction and its mined locator, generation recovery submits a replacement sidecar with `submitSourceProof` and records the replacement tracking ID. This historical delivery can recover a mined transaction after its native deadline; it cannot authorize a new payment or rebroadcast. Pending, unseen and reorged transactions do not receive historical delivery permission.

`prepareRevokeCredit` supports fee-free pre-revocation of Core grant namespaces whose token is zero or has no deployed code. Caller and detached owner authorization, grant ID, deadline and Core deployment checks still apply. Adding a fee, including through broadcaster repricing, requires deployed ERC20 code. Other token operations retain their existing deployment requirements.
