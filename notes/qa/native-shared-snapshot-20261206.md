# Native shared snapshot fixture receipt

- OpenCode 2.4.5, built native plugin, disposable HOME and all four XDG roots.
  The native service opened only the disposable database. Real session counts
  remained unchanged; owned process groups exited and the sandbox was removed.
- `bun run build:fast` and `bun run typecheck` passed. Focused native catalog,
  routing and runtime suites passed, 421 tests across 56 files.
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
| Unattested benchmark rows | The fixture carried both score families for the exact release, marked `unverified-runtime-configuration`. Case aliases and the custom proxy did not inherit scores. |
| Conditional check | Stale cache sent `If-None-Match`. A real Bun HTTP `304` renewed freshness without downloading the immutable payload, and a fresh reader saw the persisted check time. Redirects were not followed. |
| Corrupt, changed and offline | Invalid new payload and a subsequent HTTP `503` preserved the previous revision as stale. A later valid update installed a different hash that survived restart. With a corrupt disk cache and HTTP `503`, native models and local costs remained available, and an exact trusted native transport retained its bundled card without a public price. |
| Background calls | One routing call followed each explicit tool invocation. Startup and refresh made no research or catalog-classification calls, and the catalog-researcher role was not on the menu. |

## Prerelease producer cross-check

`bun script/qa/momo-native-shared-snapshot-contract.ts <producer-output-dir>`
served independently built producer `a88df20864f1bfc988efe6c93933b5e24ad9836b`
bytes to the native reader and confirmed persisted offline reuse. The SHA-256
was `d12fda4f6cc7f92a55aa2e47d6646099e3f591a0865f352de0a9e118ce09a5e0`,
size 2,328,891 bytes: 10,644 offers, two releases with mapped observations, and
only one mapped offer. The real isolated OpenCode driver also consumed those
exact prerelease bytes through loopback using `MOMO_QA_PRODUCER_OUTPUT` and
`MOMO_QA_SHARED_PROVIDER=anthropic MOMO_QA_SHARED_MODEL=claude-opus-4-5-20251101`.
The selection payload carried Arena observations only for that exact offer,
with runtime applicability unverified; no LiveBench observation was joined.

The independent frozen 12-case synthetic replay compared a price-only control
against a two-family screening surrogate. It returned 5 versus 6 lowest-cost
adequate cases, 5 versus 1 misroutes, and 0 versus 1 missed routes. This toy
replay is not a comparison of production model behavior or proof of adequate
real benchmark coverage.

For a published artifact, run the OpenCode driver with `--public` and
`MOMO_QA_SHARED_PROVIDER` plus `MOMO_QA_SHARED_MODEL` identifying an exact
published transport with a reference rate. That mode downloads and compares the
actual bytes from two isolated native OpenCode homes and captures a native
selection payload. Public verification, the full root suite, and GitHub gates
remain open.
