# Orchestration in OpenCode v2

The native entry registers owned `momo-*` agents, role permissions and durable task tools. The [earlier v1 orchestration guide](../archive/opencode-v1/orchestration.md) documents retained code, including Prometheus, Atlas, categories and `ulw-loop`; those are not the active OpenCode entry path.

## Roles and flow

```text
user → momo-orchestrator → worker or department → result → orchestrator
                         ↘ advisor consultation when configured
department → worker
```

The orchestrator coordinates and accepts work. Planner, executor and reviewer are department roles that may create worker tasks but cannot open further departments. Worker, explore, librarian, research and catalog-researcher execute leaf work. A worker may consult an eligible advisor. Advisors are read-only and cannot delegate or consult. Coordinator roles use a verified read-only tool allowlist; unknown custom or MCP actions are denied at context and execution boundaries.

`momo_task` creates and manages tasks. `momo_ask_parent` carries missing input from a managed child to its parent; unanswered questions can reach the root through OpenCode's native question UI. `momo_consult` asks one configured model for advice. Call `help` or `capabilities` on the tools to inspect operations allowed for the current role and session.

The manager selects a role and eligible model using current catalog facts. A low confidence choice or manager failure presents candidates for the existing task; a caller choice completes that decision without starting another task. Tasks record lineage, attempts, events, results and delivery. Completion of a child alone is not evidence that its output was accepted. See the [task guide](opencode-v2.md) and [model selection guide](agent-model-matching.md).
