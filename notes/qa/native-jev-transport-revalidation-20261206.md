# PR #70: bind task adequacy to the native runtime transport

Correction for source-review task `ntask_7a9d8bce-71b8-4a03-bc07-8c7a7fa88bd0`, against
`ca329fc7e837cce9f291f5f6bf95fc4ea40e23da`.

The native catalog associates a private fingerprint with the exact candidate facts
object. It does not add fields to the catalog, candidate menu, session metadata,
or requests to Jev. The additive decision-ledger field contains only a `v1:`
SHA-256 digest of the validated provider/model transport tuple: IDs, canonical
names, SDK packages, transport settings and normalized explicit HTTP endpoints.
Headers, body overrides, credentials and auth tokens are not inputs. Missing
endpoints, URLs with userinfo/query/fragment or opaque encodings, conflicting
endpoint fields, and unsupported override settings cannot prove equality.
Private credentials, server-side deployments and DNS are not attested.

Jev checks the captured finalist's fingerprint before every actual adequacy
request, including a retry. Post-Jev, scheduling, dispatch and final managed
prompt admission verify the same binding, never derive a new expected value
from current catalog data. Observed same-alias changes return new caller choices
without rerunning Jev; unavailable bindings have a distinct reason. A late
denial before the first prompt leaves the allocated session empty and requires
caller choice, which uses a new deterministic allocation. Already-used
sessions are not repurposed. The V2 prompt API accepts a session ID, not an
immutable model transport, so these client-side guards are not an atomic
compare-and-send inside OpenCode.

Version 1 decisions without a fingerprint remain readable and are never
backfilled with a current alias. Completed history remains intact. Historical
Jev selections still queued without an existing session require caller
selection. Existing Jev-assigned sessions without proof cannot make new managed
requests; already-running executions are not interrupted by this change.
Explicit caller selections do not rely on a Jev adequacy verdict.

## Focused validation

- `TMPDIR=/tmp/opencode bun test packages/omo-opencode/src/native-routing packages/omo-opencode/src/native-catalog packages/omo-opencode/src/native-task packages/omo-opencode/src/native-runtime`: 535 passed, 0 failed, 66 files.
- `TMPDIR=/tmp/opencode bun run typecheck`: exit 0.
- `native-routing/transport-binding.test.ts` exercises exact equality, unrelated
  public snapshot refresh, missing/unusable bindings, rebind before and during
  assessment, post-queue rebind, live dispatch rejection, late first-launch
  reselection, historical decisions and unchanged pool revocation.
- `native-runtime/session-runtime.test.ts` proves with a fake V2 client that a
  final transport denial never submits a prompt.
- No real OpenCode/installer/DB probe, configuration change, build, install,
  recursive submodule command, full root suite, or merge. The on-disk Open
  Design checkout was not modified. Full and isolated native QA remain pending.

## Read-only source re-review

Advisor task `ntask_0aaf62f6-be26-4db1-9c60-c4cb1f615ca4` found no remaining
first-launch path that carries Jev adequacy across an **observed** rebind. It
confirmed the admission-before-audit ordering, late first-launch reselection,
and historical record handling. This was a review of worktree source, not a
verification of a committed SHA or a runtime probe. It independently called
out the V2 check-to-prompt atomicity limit above. The coordinator instructed
holding both commit and push pending the live-QA decision.

## Follow-up: provider send boundary remains open

Read-only inspection of OpenCode v2.4.5 (`891bb1ba27226896e237752663fa4d9e5067ed1d`)
confirmed that [the runner resolves the session alias into the model used for generation](https://github.com/anomalyco/opencode/blob/891bb1ba27226896e237752663fa4d9e5067ed1d/packages/core/src/session/runner/model.ts#L115-L135).
[Request construction](https://github.com/anomalyco/opencode/blob/891bb1ba27226896e237752663fa4d9e5067ed1d/packages/core/src/session/model-request.ts#L359-L398)
can expose or override the resolved base URL, but the hook does not carry the
resolved SDK/model/canonical tuple or accept the assessed fingerprint.
The HTTP hook sees a constructed request, and OpenCode v2.4.5 can short-circuit
it with a synthetic response. The repo-pinned `@opencode/plugin` 2.0.24
does not declare that response field; [WebSocket sends also use separate hooks](https://github.com/anomalyco/opencode/blob/891bb1ba27226896e237752663fa4d9e5067ed1d/packages/core/src/session/model-request.ts#L406-L432).
A hook that only rewrites the URL would not pin the SDK or model and could
misdirect credentials. No such workaround was added.

The open acceptance test must hold the alias and role fixed, change only the
endpoint after prompt admission, and observe mock traffic at the *provider send*
boundary: the old attempt must use the original endpoint or send nothing.
This is not covered by the fake prompt-submission test above. The coordinator
directed preserving the current patch and recording this as an upstream
execution-boundary blocker; no launcher or provider-send probe was run.

## Final isolated QA: momo admission boundary

Three real OpenCode 2.4.5 service runs loaded the `build:fast` momo bundle and
invoked the actual `momo_task.create` through the root agent's Code Mode. All
manager, root and worker replies were local mocks. Both mock worker endpoints
advertised the same deployment. The provider transform changed only the
worker provider endpoint and reloaded it through OpenCode; the fixture read
the changed endpoint back through `ctx.provider.list()` and the unchanged
alias/deployment through `ctx.model.list()`.

| Scenario | Observed momo result | Worker prompt requests |
| --- | --- | --- |
| Stable | `candidate` then `modelAdequacy` (`adequate`); task `succeeded`, returning the mock worker result. The ledger retained an assessed transport digest. | Exactly one marked assignment to `/worker-A/v1/chat/completions`. |
| Rebind during candidate reply, before adequacy | Candidate request still offered `worker\|qa-worker/unchanged-alias`. No adequacy request was made. The task became `awaiting_selection` with `Jev finalist runtime transport changed; choose from refreshed candidates`. | Zero to A or B; no managed session allocated. |
| Rebind while adequacy reply was pending | Jev returned `adequate` for the original finalist. Momo rejected reuse, returning the same `awaiting_selection` reason and no Jev replay. | Zero to A or B; no managed session allocated. |

In both negatives, the same alias remained available in a fresh momo catalog
snapshot and B returned the same deployment ID from `/models`. SSE recorded
`provider.updated`, `model.updated` and `session.tool.success` in both negative
runs; the stable run recorded `session.tool.success`, a managed
`session.created` event and successful execution. The trace distinguishes
discovery GETs from prompts. This proves the candidate-to-admission recheck
for an **observed** rebind, not an atomic check at OpenCode's provider-send
boundary. The queued, retry and final pre-prompt edges were tested with
focused unit fixtures, not exercised as separate live scenarios.

- Release asset `834490417`: archive size `133365866` bytes; SHA-256
  `51a439e5522d4dd05c2ac8e97cf3cfddeffdc3d4116f644acb901741d940fdff`.
  Before launch, `cmp` verified the task-owned regular ELF against the only
  archived member. Executable SHA-256:
  `2447043d446e3de367d76f2b9b46983d317c53ec058e020178b13ec096c02181`.
- Source tree `fedbdb9e264e4f7cbb42d802702c176ed4a3dd35` on
  `ca329fc7e837cce9f291f5f6bf95fc4ea40e23da`; exact scoped Git patch SHA-256
  `cf301dcd8d86183a9151409b1bc16f1659423ecb18ec13f8a5e4b9f5be8b7128`.
  Built `dist/index.js` SHA-256:
  `50cda4e8102d993595b6d01cb0c9f8cdf8fcc9629d1d6c0cbad0133d7d2609e1`.
- The service inherited a distinct Linux network namespace with only loopback
  and no IPv4 or IPv6 nonlocal routes. Before launch, loopback TCP worked and
  nonlocal IPv4 and IPv6 connects returned `ENETUNREACH`. Each service used a
  disposable site and HOME, XDG data/config/state/cache/runtime, and an allowlisted
  PATH without OpenCode. Only the verified absolute ELF was executed. The user
  launcher, install, config and database were not read or used. The observed
  database descriptors all pointed into each disposable root. All process
  groups exited and the roots were removed. No public fetch or external
  inference was needed.
- Fresh validation: 535 focused tests passed (66 files), typecheck passed,
  and one `build:fast` passed. Full root tests and the guarded build were not
  rerun against the known unrelated dirty Open Design checkout; they are not
  passes. No hosted gate is inferred from the local result.
- Local reproduction and raw receipts:
  `.omo/evidence/20261206-transport-guard/` (`run.sh`, `probe.ts`,
  `isolation-run.txt`, `*-receipt.json`, `*-ledger.jsonl`, and build/test logs).
