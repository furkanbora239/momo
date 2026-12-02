# Native OpenCode features

The active OpenCode v2 plugin registers owned `momo-*` role files, direct permission hooks, a native task engine, model catalog, routing manager and search tools. The [README](../../README.md) provides the architecture and the [task guide](../guide/opencode-v2.md) shows the user flow.

| Feature | Current behavior |
| --- | --- |
| Orchestration | `momo-orchestrator` delegates to workers or planner, executor and reviewer departments; departments may assign workers. |
| Task lifecycle | `momo_task` records durable tasks, child lineage, progress, results, cancellation and delivery; OpenCode owns native session and task visibility. |
| Questions | `momo_ask_parent` carries managed child questions to the parent, with root escalation through native question UI. |
| Consultation | `momo_consult` asks an eligible explicitly configured advisor. Advisors are read-only. |
| Model choice | The session model drives the orchestrator; Jev and catalog facts route eligible children, with caller choice on unresolved decisions. |
| Controls | `/pool`, `/providers`, `/advisor-pool` and `/mcp-policy` manage routing and connector policy. |
| Search | Native LSP, ast-grep, file and text search are active; graph search remains disabled after freshness QA. |

The [former feature reference](../archive/opencode-v1/features.md) covers the earlier OpenCode path, including category delegation, old hooks, translator commands, Team Mode and sidebars. Those modules remain in the repository but are not registered by the native entry. Codex and Senpi are separate retained adapters; see their [Codex README](../../packages/omo-codex/README.md) and [Senpi guide](../guide/senpi-task.md).
