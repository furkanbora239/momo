# What momo does in OpenCode v2

momo is a modified fork of [oh-my-openagent](https://github.com/code-yeongyu/oh-my-openagent), distributed under [SUL-1.0](../../LICENSE.md). It adds a native OpenCode v2 orchestrator, durable delegated tasks, model routing and bounded consultation. See the [README](../../README.md) for license and attribution details.

The orchestrator uses the OpenCode session model selected with `/models`. It can delegate to a worker or to a planner, executor or reviewer department. Departments can assign workers; workers execute and consult but cannot delegate. Advisors give read-only advice from an explicitly configured pool. Native role permissions apply at session and tool boundaries.

Routing considers connected models, pool and provider controls, current catalog facts, task constraints and verified model prices. If a choice cannot be made confidently, momo presents eligible candidates to the caller. It does not silently replace a selected model. Tasks and results persist across service restart, including attempts and delivery.

To get started, [install from this checkout](installation.md), then follow the [first task guide](opencode-v2.md). For details, read [orchestration](orchestration.md), [model selection](agent-model-matching.md), and the [native configuration reference](../reference/configuration.md).

The prior v1 overview and its commands are kept as [history](../archive/opencode-v1/overview.md).

The [sample JSONC files](../examples) also describe v1 agent and category mappings. Use the current [native configuration reference](../reference/configuration.md) for new projects.
