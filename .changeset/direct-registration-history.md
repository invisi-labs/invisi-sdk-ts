---
"@invisi-labs/sdk": patch
"@invisi-labs/rpc": patch
"@invisi-labs/session": patch
---

Preview initial address registrations using pinned trusted reads, then rebuild the transaction against an independent chain before signing. Reject changes to a tracked registration hash. Recover payments funded by the public wallet, including mixed funding and relay submissions, without treating change as new income.
