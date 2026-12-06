# Install momo for OpenCode v2

This page covers the active OpenCode adapter in this checkout. The [OpenCode v2 task guide](opencode-v2.md) shows the first task and role switching. For retained adapters, use the [Codex Light README](../../packages/omo-codex/README.md) or [Senpi task guide](senpi-task.md). The former OpenCode v1 installation guide is [archived](../archive/opencode-v1/installation.md).

## From this checkout

Use Bun in the repository root:

```bash
bun install
bun run build
```

Register the package root in the OpenCode v2 configuration loaded by your OpenCode process. Replace the placeholder with the absolute path to this checkout:

```json
{
  "plugins": ["file:///absolute/path/to/momo"]
}
```

Start `opencode` in your project. Select **momo-orchestrator** and choose its model with OpenCode's `/models` control. The orchestrator inherits that session model. OpenCode owns agent and task visibility; momo adds `/pool`, `/providers`, `/advisor-pool`, and `/mcp-policy` controls.

This checkout also offers `/momo-profile` to select a project routing profile, `/momo-profile-manage` to manage saved profiles, and `/momo-routing` to edit the active profile's decision model and worker pool. These settings route delegated work; they do not replace the model selected for the current chat. For a new terminal chat, the [chat launcher](../reference/cli.md) remembers its last available model per project and server.

The package registration loads the native plugin and its `./tui` export. Do not register the same checkout again in `cli.json` or `tui.json`. momo installs its owned agent markdown files while preserving conflicting user-owned files. Check the [README](../../README.md#install-from-this-checkout) for setup details and [native migration notes](../../NATIVE_V2_MIGRATION.md) for compatibility limits.

## Existing installations and other editions

The repository still contains a legacy `oh-my-opencode install` CLI and the Codex and Senpi adapters. Its historical OpenCode provider questionnaire and agent mappings describe the earlier v1 integration; they are not a native v2 setup recipe. The [CLI reference](../reference/cli.md) distinguishes native commands from retained installer commands.

If you manage external MCP servers in OpenCode configuration, run `oh-my-opencode mcp-manage` before the next OpenCode start to adopt native startup control. It writes a private backup and keeps server definitions in OpenCode configuration. Review the reported backup before removing momo so you can restore the original startup flags. See the [README MCP policy section](../../README.md#code-search-and-retained-adapters).
