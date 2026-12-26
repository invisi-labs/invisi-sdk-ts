# @invisi-labs/primitives

## 1.3.16

- Release with the fixed SDK 1.3.16 package group. Cryptographic formats and wallet identities are unchanged.

## 1.3.15

- Release with the fixed SDK 1.3.15 package group. Cryptographic formats and wallet identities are unchanged.

## 1.3.14

- Release with the fixed SDK 1.3.14 package group. Cryptographic formats and wallet identities are unchanged.

## 1.3.13

- Release with SDK 1.3.13. Cryptographic formats and wallet identities are unchanged.

## 1.3.11

- Release with the fixed SDK 1.3.11 package group. Cryptographic formats and wallet identities are unchanged.

## 1.3.10

- Release with the fixed SDK 1.3.10 package group. Cryptographic formats and wallet identities are unchanged.

## 1.3.8

- Release with the fixed SDK 1.3.8 package group. Cryptographic formats and wallet identities are unchanged.

## 1.3.7

- Release with the fixed SDK 1.3.7 package group. Receiving-signature v1 addresses, cryptographic formats and wallet identities are unchanged.

## 1.3.6

- Release with the fixed SDK 1.3.6 package group. Receiving-signature v1 address derivation, wallet identities and cryptographic formats are unchanged.

## 1.3.5

- Reduce browser startup code using public ethers subpaths, lazy provider integration and compact published output; retain public ESM/CommonJS exports and source maps where configured.

- Derive new v1 receiving keys from an authenticated EVM personal signature, preserving independent viewing/detection capabilities and canonical owner binding.

## 1.3.4

- Canonicalize validated Credit owner and spender identities to lowercase EVM addresses. Hex casing does not change commitments or encrypted delivery payloads; nonzero 20-byte identity validation remains required.

## 1.3.3

- Replace Credit revocation shard/slot pairs with a positive uint128 `grantId` throughout Credit state, commitments, disclosures, delivery encryption and wallet serialization. Add `generateCreditGrantId` and `normalizeCreditGrantId`; generate identifiers with Web Crypto and reject zero, out-of-range and noncanonical decimal values.
- Encode Credit deliveries with envelope version 4 and a 16-byte grant identifier; refresh authorization, delivery and wallet interoperability vectors.
- Migration: update persisted Credit records and callers to the new `grantId` schema and matching Core deployment. Historical shard/slot Credit state, commitments and delivery envelopes are not interchangeable with the new schema; do not reinterpret an old identifier as a grant ID.

## 1.3.2

- Align the fixed SDK release group with optional Payment Router support and independently authenticated Core and Provenance resource loading.

## 1.3.1

- Accept unified CreditDraw events in indexed Credit RPC responses, including post-debit state deliveries.
- Preserve canonical block, range, membership, duplicate and ciphertext checks; restore automatic IPP Credit reconciliation.
- Allow up to ten minutes for npm metadata and archive propagation while requiring matching archive integrity.

## 1.3.0

- Recognize owner-only Credit initial-payment authorization with the combined statement domain.

## 1.2.7

- Release with the SDK 1.2.7 package group, which includes the Barretenberg WASM SRS sizing fix.

## 1.2.6

- Update GitHub repository and release references to the `invisi-labs` organization.

## 1.2.5

- Reduce Decaf377 FMD clue-generation work with a fixed-field inverse square root, shared scalar multiplication and a bounded cache of public clue-key precomputations. Preserve canonical encodings, deterministic cross-language clue bytes and fresh per-clue randomness.

## 1.2.4

- Refresh gas benchmarks for the optimized Protocol contracts and validate authorization boundaries.

## 1.2.3

- Align the fixed package group with native-chain finality, offline transaction preparation, preparation-read reuse and shared portable Note interoperability checks.


## 1.2.2

- Require complete public receiving material for Wallet; keep identity-only authorization and decryption bound to explicit owner addresses.

## 1.2.1

- Pass complete delivery detection/decryption context and distinguish operational errors from unresolved authentication results.


## 1.2.0

- Align the six modules: pure primitives/protocol, independent prover/rpc, stateless sdk, managed session; retain React/Vue adapters.

- Expose explicit App delivery decryption with context-bound plaintext validation and standard wallet authorization.
- Keep the complete workspace release pinned to exact 1.2.0 package dependencies.


## 1.1.7

- Organize cryptography, delivery and wallet capabilities into focused modules.

## 1.1.6

### Patch Changes

- Finalize context-bound NoteOutput creation, optional funds delivery, and EVM receiving-key resolution during preparation.
- Align broadcaster discovery, quoting and fee-funded transaction preparation with the current contracts.
- Refresh authenticated proof metadata, gas references, and wallet update batching.

## 1.1.5

### Patch Changes

- Align the fixed workspace release and internal dependency versions with 1.1.5.

## 1.1.4

## 1.1.3

### Patch Changes

- Support per-Credit single, UTC daily and UTC monthly spending limits, tracking actual usage even while a limit is disabled. Allow owner-authorized unexpired top-ups to update limits without resetting usage.

    Use authenticated Credit envelope version 5 and current Credit circuits, with chain-derived period validation and confirmed block timestamps for recovery. Previous Credit formats are rejected; compatible Protocol deployments and Protocol RPC v1.1.2 are required.

    Refresh real-verifier Credit gas references across creation, all four full/partial draw tiers, unchanged/changed-policy top-ups and cancellation. Synchronize 61 TypeScript/Go estimation vectors and document transaction gas-limit constraints.

## 1.1.2

### Patch Changes

- Support optional encrypted output memos of up to 256 bytes, with text and arbitrary byte payloads across funds notes, Credit lifecycle, storage, recovery and scoped disclosure.

    Use version 2 funds envelopes, version 4 Credit envelopes and length-prefixed aggregate deliveries. Keep the contract and RPC API at version 1, synchronize interoperability vectors, and update the examples. Deployments must support the new envelope formats.

## 1.1.1

### Patch Changes

- Use owner-authorized EIP-712 receiving-key registration with ERC-1271 support and direct owner calls. Registry operations become ready after signing and require no registration proof.

    Authenticate each Protocol's immutable registry binding, refresh current contract ABIs, and remove the registration circuit and obsolete private registration authorization APIs. Update registry examples and verify shared TS/Go signature vectors.

## 1.1.0

### Minor Changes

- Wallet capabilities, receiving addresses, note and Credit cryptography, encrypted delivery, and FMD detection.

## 1.0.2

## 1.0.1

### Patch Changes

- Export TREE_DEPTH protocol constant from @invisi-labs/primitives; @invisi-labs/tree now imports it instead of hardcoding.
