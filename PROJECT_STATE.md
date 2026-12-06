# PROJECT_STATE.md — momo (My Oh My Openagent)

**Last checked:** 2026-12-02 against `origin/dev` at `a48dbd04b`.
This is the active OpenCode map. Local branches and uncommitted work can differ; check
Git history and the exact worktree before treating a local experiment as shipped.

## Purpose and active entry

momo is a token-efficient, cheap-provider-first fork of oh-my-openagent under SUL-1.0.
The OpenCode adapter is the primary shipped surface. Its active v2 entry is
`packages/omo-opencode/src/index.ts`; retained v1 modules and the Codex, Senpi and
native `omo` adapters are not alternative OpenCode execution paths. The root agent
uses the OpenCode chat model. The `chat` launcher asks for a model for a new chat;
reopened sessions retain their model. See [the v2 user guide](docs/guide/opencode-v2.md).

The active role bodies live in `packages/omo-opencode/assets/native-agents/`. The
orchestrator can route directly to workers or through planner, executor and reviewer
departments. Departments can assign workers, while workers can request consultation
but cannot delegate. Advisors are bound on demand, readonly and cannot delegate or
consult. Coordinator actions use a verified readonly allowlist; unknown custom/MCP
actions are denied at context and execution boundaries. A user can also select a
direct worker role in OpenCode. Native role switching preserves pending work and
continuity in the same chat.

## Native task and routing contracts

- `src/native-runtime/` provides `momo_task`, `momo_consult`, role permissions,
  advisor handling and the OpenCode session bridge. Caller identity comes from the
  runtime, not user-supplied tool fields.
- `src/native-task/` owns durable task trees, execution events, scheduling, parent
  questions, delivery, cancellation and restart. Results and retries preserve
  identity. A pre-work provider rejection can use a qualified alternate worker;
  a bounded `Retry-After` can queue one durable retry of the original worker when
  no alternate qualifies. If work may have started, inspect before retrying.
- `src/native-routing/` and `src/native-catalog/` own Jev manager decisions,
  eligible candidates, caller selection, cached job classes, model cards, research,
  rate evidence and versioned ledgers. Jev is replaceable routing, not an agent.
  Its active selection path chooses an eligible owner (topology and role), then
  a model from the filtered pool. It compares at most 60 offers and 16 KiB of
  serialized request data per question. If it splits the menu, it compares
  the winners recursively; a missing batch verdict never authorizes dispatch.
  The finalist gets a task-adequacy check and, when the current native catalog
  exposes an explicit effort-only variant, a native effort selection. The
  exact selected variant is stored and rechecked with the model transport.
  Uncertain or failed routing returns eligible choices; selection revalidates the
  ticket without silently substituting a model or replaying Jev.
- Provider and hard-allow pool controls constrain every candidate. The project
  `.omo/omo.jsonc` `[opencode]` settings and normal config layering provide model,
  advisor and project policies. An empty general pool permits all models; an empty
  advisor pool disables consultation. `/pool`, `/providers`, `/advisor-pool` and
  `/mcp-policy` expose the active native controls.

The native catalog downloads one versioned, validated public snapshot from
`furkanbora239/momo-model-catalog`. Public evidence is joined onto exact eligible
transports and never determines endpoint availability, a free entitlement, or
account cost. Provider-visible facts and reviewed exact bundled cards remain
available offline. Unknown prices and abilities remain unknown without independent
source fetching, automatic research, or background Jev classification.
On-demand native task routing uses the configured audited Jev binding separately;
the verified public anonymous manager binding remains distinct from account models.

The earlier LiteLLM reader (PR #66) and model research are not active startup paths.
PR #67 added an **offline** sparse menu scorer and a capped synthetic QA runner in
`script/offline-menu-router/`. It is an evaluation artifact, not the live Jev
router or a proven production selection success rate.

## Search and project MCPs

`src/native-search/` bundles LSP and ast-grep transports. The installer prepares a
checksum-pinned managed ast-grep binary; language servers remain separate. Native
read/text search is available. Codebase Memory MCP is a disabled candidate because
automatic freshness failed fixture QA; no graph result is assumed current.

`src/native-mcp/` stores project policy in `.omo/omo.jsonc` as `off`, `on-demand` or
`always`. Native search defaults to always, graph candidates to off and external
connectors to on-demand. `momo_mcp` grants transient activation of known connectors
without changing persistent policy or role permissions. The installer or `mcp-manage`
must adopt native connector startup before OpenCode launches; definitions and secret
references stay in native configuration and private backups. Existing native disables
and `disabled_mcps` remain hard denies. See the [project MCP receipt](notes/qa/native-project-mcps-20261115.json)
for isolated OpenCode 2.3.0 acceptance and its limits.

## Verification and current boundaries

The October native migration and activation PRs #30–34 landed on `dev`. Its original
QA, branch recovery advice and old pending gates are archived in
[the October handoff](notes/native-v2-handoff-20261012.md). Subsequent `dev` work
includes native tool discovery, catalog and quota repair, managed search/MCP policy,
role interactions, bounded worker recovery, the chat model choice, model cards,
Git reference rates and the offline scorer. Receipts under `notes/qa/` establish
specific isolated OpenCode scenarios; they do not prove performance on arbitrary
production providers or models. PR #36 remains an open, unmerged visibility change
at this check. Verify current PR state before relying on that status.

For OpenCode behavior changes, run `bun run typecheck` and focused `bun:test` tests,
then drive the built plugin in isolated real OpenCode with the `opencode-qa` skill.
The full root suite is `bun test`; `bun run build` checks the bundle. Do not touch
the real user OpenCode database during QA. Other adapters have separate heavy gates.
Current architecture details are in [NATIVE_V2_MIGRATION.md](NATIVE_V2_MIGRATION.md).

## Working constraints

Use Bun for the root workspace and tsgo for typechecking; the vendored Node-targeted
packages listed in `AGENTS.md` are the npm exception. Keep upstream license notices
and the prominent momo modification notice. Never write prompt wording assertions in
tests. Deliver changes through reviewable PRs to `dev`; promote `dev` to protected
`main` only after verification. Before broad repository exploration, read this file
and current Git state; historical v1 directory names are not evidence of active
wiring.
