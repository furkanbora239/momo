# CLI reference for the native OpenCode path

The active OpenCode adapter loads from the package root's plugin and `./tui` exports. The repository's CLI also contains retained v1 installer commands. This page covers the commands relevant to the native path; the [former CLI reference](../archive/opencode-v1/cli.md) is historical.

From a built checkout, run the CLI with `bun /absolute/path/to/momo/dist/cli/index.js <command>`. The published binary name is `oh-my-opencode`; check `--help` for the exact command flags in your installed version.

| Command | Purpose |
| --- | --- |
| `run <message>` | Start or attach to OpenCode v2 and wait for native momo tasks to finish and deliver results. Supports `--agent`, `--model`, `--directory`, `--attach`, `--session-id`, `--json` and related flags. |
| `doctor` | Diagnose installation health; supports `--status`, `--verbose`, `--json` and `--platform`. |
| `mcp-manage` | Adopt external MCP startup control for an existing native installation, preserving a private backup. |
| `catalog export` / `catalog validate` | Export researched model cards for review or validate a card registry. |
| `config migrate` | Migrate legacy configuration into the unified `omo.jsonc` layout. Try `--dry-run` first. |
| `chat [directory]` | Open a fresh terminal chat. Reuses the last available model for the same project and server; `--choose-model` opens the picker again, and `--model provider/model` selects and remembers a model directly. A cancelled picker creates no session. |

The `chat` preference affects the launcher, not OpenCode's built-in `/new` or an existing chat. The old `install` questionnaire and legacy `run` examples in retained CLI help may still refer to v1 agents. For a native checkout install, follow the [installation guide](../guide/installation.md). The CLI implementation is in [`cli-program.ts`](../../packages/omo-opencode/src/cli/cli-program.ts); its help output is the exact flag source for a built version.
