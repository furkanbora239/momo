# AGENTS.md — momo (My Oh My Openagent)

**momo** is a token-efficient, cheap-provider-first fork of
[oh-my-openagent](https://github.com/code-yeongyu/oh-my-openagent) (upstream npm:
`oh-my-opencode` / `oh-my-openagent`). An agent harness that extends OpenCode with an
orchestrator + subagents, `ulw-loop`, team mode, and background agents.

**North star:** a cheap orchestrator that plans, delegates aggressively to cheaper
subagents, picks subagent models at runtime from a live catalog, and emits as few
output tokens as possible. Big models act as bound-on-demand advisors, never default
executors. Zero-config start: the opencode `/models` selection is the main model.
Optimized defaults for opencode-go + neuralwatt; any number of providers supported.

## Active OpenCode architecture

OpenCode uses the v2 native entry in `packages/omo-opencode/src/index.ts`. Read
`PROJECT_STATE.md` and `NATIVE_V2_MIGRATION.md` before implementation. The October
handoff in `notes/native-v2-handoff-20261012.md` is historical evidence, not a live
work queue. Check current `dev` and open PRs before using its old branch advice.

- `src/native-task/`: durable tasks, execution events, forms, delivery and restart.
- `src/native-routing/` and `src/native-catalog/`: replaceable Jev manager, current
  eligible model facts, caller selection, cached job classes and versioned
  routing/outcome logs. Bundled model cards are in `assets/model-catalog.json`.
- `src/native-runtime/`: `momo_task`, `momo_consult`, actual role permissions,
  advisor pool and native session bridge. Coordinators use a verified readonly
  allowlist; unknown custom/MCP actions are denied at context and execution boundaries.
- `assets/native-agents/`: one owned markdown body per role, no family variants.
- `src/cli/native-run/` and `src/v2/tui/`: active native CLI and catalog controls.
- `src/native-search/`: bundled LSP and ast-grep transports; the managed graph
  candidate remains disabled after failed freshness QA.
- `src/native-mcp/`: project MCP policy and on-demand activation. Native startup
  adoption requires the installer or `mcp-manage` before OpenCode launches.

The legacy agent/category/hooks/translator modules remain in-tree but are not the
active OpenCode path. Do not restore the v1 bridges, reconciler, alternative
delegation or todo continuation. Other adapters, shared cores, legal notices and
general repository conventions remain applicable.

## License (fork-critical)

SUL-1.0 "Sustainable Use License" (`LICENSE.md`) — **not** OSI open source.
- Keep all upstream copyright/license notices; add a prominent "MODIFIED" notice
  identifying this as the **momo** fork.
- Free non-commercial use + redistribution only; do **not** relicense (e.g. to MIT).

## Toolchain

- **Bun only** for the root workspace (never npm/yarn/pnpm) — EXCEPT the vendored
  Node-targeted packages built with npm: `packages/lsp-tools-mcp`, `packages/lsp-daemon`,
  `packages/ast-grep-mcp`, and `packages/omo-codex/plugin`.
- Typecheck uses **tsgo** (`@typescript/native-preview`), not `tsc`.

## Codex development orchestration

This section governs Codex's work in this repository. It does not change the behavior,
roles, or routing of agents shipped by momo or used by OpenCode at runtime.

- The coordinator is an orchestrator: delegate repository reads and searches, edits,
  tests, QA, and independent reviews to right-sized subagents. Do not inspect source
  files or run implementation/verification commands directly; split the work, route
  it, supervise the evidence, and accept or send back each result.
- Route each assignment to the cheapest available adequate model, using current
  catalog identifiers rather than pinning a model version. Prefer a Luna-family model
  for routine reads, searches, and straightforward work; use a Sol-family model when
  harder reasoning or broader integration warrants it. Keep each assignment scoped,
  self-contained, and explicit about its deliverable and verification evidence.
- Preserve the repository's branch and commit practices: isolate work when the
  checkout has unrelated changes, make focused commits after meaningful verified
  steps, and deliver changes through a PR to `dev`. Never push directly to `main`.
- Accept work only when its requested criteria have evidence and an independent
  review has checked the resulting diff. Re-delegate failed or incomplete criteria
  with the missing evidence identified.

## Commands

```bash
bun test                          # full root suite (single process)
bun test <path/to/file.test.ts>   # one file
bun run test:fast                 # faster subset
bun run typecheck                 # tsgo across all packages
bun run build                     # ESM bundle of the OpenCode plugin
bun run build:schema              # regenerate assets/oh-my-opencode.schema.json
```

There is **no lint script**; the gate is `bun run typecheck` + `bun test`.
`test:codex` / `test:senpi` are separate heavy gates for those adapters.

## Layout (non-obvious)

The OpenCode plugin is **not** in a root `src/` — it lives in `packages/omo-opencode/src/`.
A refactor split the monorepo into ~20 pure-TS `*-core` packages + harness adapters:

- `packages/omo-opencode/` — OpenCode plugin (entry `src/index.ts`) — momo's focus
- `packages/omo-codex/` — Codex CLI "Light" edition (retained, not the focus)
- `packages/omo-senpi/` + `packages/senpi-task/` — Senpi native engine (retained, not the focus)
- `packages/omo-native/` — native `omo` CLI distribution (retained, not the focus)
- `packages/{prompts-core,delegate-core,model-core,rules-engine,hashline-core,team-core,...}` — harness-neutral core

momo surfaces the **OpenCode** adapter only by default. The other adapters are kept
in-tree (disabled, not deleted) so they can be revisited or repurposed later.

## Active OpenCode work — where to change things

The current architecture and verification limits live in [`PROJECT_STATE.md`](./PROJECT_STATE.md).
Use the native paths below for OpenCode behavior:

- `packages/omo-opencode/assets/native-agents/`: owned role prompts. The main
  orchestrator inherits the OpenCode chat model; other roles are routed at task time.
- `packages/omo-opencode/src/native-runtime/`: `momo_task`, `momo_consult`, caller
  identity, role permissions, advisor consultation and native session integration.
  Coordinators use verified readonly actions; workers perform shell and edits.
- `packages/omo-opencode/src/native-task/`: durable task tree, scheduling, questions,
  delivery, retry, cancellation and restart reconciliation.
- `packages/omo-opencode/src/native-routing/` and `src/native-catalog/`: eligible
  model facts, Jev routing, bounded caller choices, price provenance, model cards,
  research and durable decision/outcome evidence. Unknown price or ability stays
  unknown; no silent model fallback.
- `packages/omo-opencode/src/native-mcp/` and `src/native-search/`: project MCP
  activation policy and bundled LSP/ast-grep search. The graph candidate is off
  because its freshness test failed.
- `packages/omo-opencode/src/cli/native-run/` and `src/v2/tui/`: native CLI and
  project controls (`/pool`, `/providers`, `/advisor-pool`, `/mcp-policy`).

Model and advisor controls use the project's `.omo/omo.jsonc` `[opencode]` settings
with the normal config layering. The root model comes from the current OpenCode
chat selection. The hard-allow model pool and provider controls constrain routing;
an empty general pool allows all, while an empty advisor pool disables consultation.
The published `dev` branch is the source of truth for shipped behavior. Work in the
user's dirty checkout may be ahead of `dev`; verify its exact commit or diff before
calling a local feature released.

Historical v1 files under `src/agents/`, `src/tools/delegate-task/`,
`src/features/background-agent/` and `src/hooks/` remain for retained adapters
and reference. Their old catalog MCP, category fallback, prompt translator and
sidebar instructions do not describe the active v2 entry. Shared core packages
must be checked individually: for example, native routing imports `decision-core`.

## Conventions

- kebab-case files/dirs; `index.ts` barrel exports; **no catch-all files**
  (`utils.ts`/`helpers.ts`/`service.ts` banned); ~200 LOC soft cap.
- Factory pattern `createXXX()` for tools/hooks/agents.
- Relative imports within a module; barrel imports across modules; **no `@/` aliases**
  (except `packages/web/`).
- Tests: `bun:test`, given/when/then style; **never Arrange-Act-Assert comments**.
- No `as any`, `@ts-ignore`, `@ts-expect-error`, no empty `catch {}`, no emojis, no
  em-dashes or AI filler ("simply", "obviously").
- **Never assert authored prompt wording** in tests (prompt/prose contract tests are
  forbidden) — test routing/parsing/behavior instead. Structural assertions that
  verify which tools, skills, or sections are wired into a prompt (e.g.
  `toContain("task_create")`, `toContain("<momo_core_behavior>")`) are legitimate
  behavior tests and are allowed.

## Verification

Typecheck + focused tests are the minimum. For prompt/behavior changes, drive the real
harness (`bunx oh-my-opencode run <msg>` or opencode) to confirm the change actually
takes effect — a green typecheck is not behavioral proof. Use the `opencode-qa` skill
for evidence (isolated XDG, no touching the real user opencode DB).

Before QA worktrees or builds, follow [momo-disk-qa](.agents/skills/momo-disk-qa/SKILL.md).
Do not recursively initialize submodules. Use `bun run build:fast` for routing and
catalog QA; reserve frontend acquisition for full packaging checks.

### Branch strategy

- `main`: protected stable snapshot (default branch; ruleset `protect-main`: `pull_request` + `non_fast_forward` + `deletion`; direct pushes rejected, GH013).
- `dev`: integration branch; all work lands on `dev` via PR (`gh pr create --base dev ...`).
- Promote a verified `dev` state (typecheck clean, `bun test` green, live-verified) via a dev-to-main PR; that is the only way `main` advances.

## Current delivery notes

- Native v2 activation and its October acceptance are complete on `dev`.
  [The October handoff](./notes/native-v2-handoff-20261012.md) is an archive.
- Current `dev` also includes project MCP policy and clean native search, native
  role interactions and worker recovery, shared model cards, chat model choice,
  Git-sourced reference prices, and an offline menu scorer. Check the current
  source and QA receipts before changing any of these contracts.
- Open pull requests and uncommitted local work may add behavior beyond `dev`.
  Verify branch ancestry and inspect the exact diff before documenting them as
  merged features.

## References

- `README.md` (this fork) / `README.upstream.md` (original)
- `PROJECT_STATE.md` — Project architecture, active status, and cold-start context
- `notes/deepseek-harness.md` — reference note (not the fork's target)
- `packages/*/AGENTS.md` — per-package details
