# Native shared snapshot fixture receipt

- OpenCode 2.4.5, built native plugin, disposable HOME and all four XDG roots.
  The native service opened only the disposable database. Real session counts
  remained unchanged; owned process groups exited and the sandbox was removed.
- `bun run build:fast` and `bun run typecheck` passed. Focused native catalog,
  routing and runtime suites passed, 418 tests across 56 files.
- The full workspace build passed after initializing the worktree's pinned
  frontend submodules. The separate stock objective-flow probe timed out waiting
  for acceptance on both this branch and unchanged `origin/dev` on OpenCode
  2.4.5; this receipt does not count that probe as passed.
- Reproduce with `MOMO_NATIVE_OPENCODE_BIN=/absolute/path/to/real/opencode bun script/qa/momo-native-shared-snapshot.ts`.
  The driver uses loopback responses for the snapshot and all inference requests,
  sends an actual `momo_task.create` through OpenCode and checks the outgoing
  native selection payload. No inference API or upstream model catalog was called.

| Scenario | Observed |
| --- | --- |
| Cold start | One manifest request and one matching immutable snapshot request. The exact official transport kept its `$0.50/M` native input rate and gained a separate `$1.25/M` public reference. |
| Endpoint and pool checks | A case variant and a custom proxy using the same transport ID received no reference. An authoritative live `/models` response excluded a missing model; the selection payload excluded a pool-denied model. |
| Unattested benchmark rows | The fixture validates both score families, but the native selection payload says `unknown` for applicability. No release-only inheritance. |
| Conditional check | Stale cache sent `If-None-Match`. A `304` renewed freshness without downloading the immutable payload. |
| Corrupt, changed and offline | Invalid new payload and a subsequent HTTP `503` preserved the previous revision as stale. A later valid update installed a different hash that survived restart. With a corrupt disk cache and HTTP `503`, native models and local costs remained available, and an exact trusted native transport retained its bundled card without a public price. |
| Background calls | One routing call followed each explicit tool invocation. Startup and refresh made no research or catalog-classification calls, and the catalog-researcher role was not on the menu. |

This receipt covers a synthetic contract, not a released artifact. To test the
published contract, run the same driver with `--public` and set
`MOMO_QA_SHARED_MODEL` to an exact published OpenAI transport with a reference
rate. That mode independently downloads and compares the actual bytes from two
isolated native OpenCode homes and exercises one real native selection payload.
Publication, contractual benchmark applicability, the full root test suite, and
GitHub gates remain separate acceptance checks.
