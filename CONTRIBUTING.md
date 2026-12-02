# Contributing to momo

First off, thanks for taking the time to contribute! This document provides guidelines and instructions for contributing to momo, the token-efficient fork of oh-my-openagent.

## Table of Contents

- [Code of Conduct](#code-of-conduct)
- [Language Policy](#language-policy)
- [Getting Started](#getting-started)
  - [Prerequisites](#prerequisites)
  - [Development Setup](#development-setup)
  - [Testing Your Changes Locally](#testing-your-changes-locally)
- [Branching & Repository Rules](#branching--repository-rules)
- [Development Environment](#development-environment)
- [Credentials & Isolation](#credentials--isolation)
- [Project Structure](#project-structure)
- [Development Workflow](#development-workflow)
  - [Build Commands](#build-commands)
  - [Code Style & Conventions](#code-style--conventions)
- [Making Changes](#making-changes)
- [QA Discipline](#qa-discipline)
- [Pull Request Process](#pull-request-process)
  - [PR Checklist](#pr-checklist)
- [Publishing](#publishing)
- [Getting Help](#getting-help)

## Code of Conduct

Be respectful, inclusive, and constructive. We're all here to make better tools together.

## Language Policy

**English is the primary language for all communications in this repository.**

This includes:

- Issues and bug reports
- Pull requests and code reviews
- Documentation and comments
- Discussions and community interactions

### Why English?

- **Global Accessibility**: English allows contributors from all regions to collaborate effectively
- **Consistency**: A single language keeps discussions organized and searchable
- **Shared Review Language**: A common language keeps repository discussions searchable

### Need Help with English?

If English isn't your first language, don't worry! We value your contributions regardless of perfect grammar. You can:

- Use translation tools to help compose messages
- Ask for help from other community members
- Focus on clear, simple communication rather than perfect prose

## Getting Started

### Prerequisites

- **Bun** 1.3.12 (CI-pinned) - The only package manager for the workspace itself
- **Node** 24 - Required for vendored packages (lsp-tools-mcp, lsp-daemon, git-bash-mcp) and the Codex plugin build via npm
- **git** - Version control
- **tmux** (optional) - Enables the `interactive_bash` tool and Team Mode visualization

### Development Setup

```bash
# Clone the repository (with the frontend provenance submodules)
git clone --recurse-submodules https://github.com/furkanbora239/momo.git
cd momo

# If you cloned without --recurse-submodules, initialize them now (non-fatal offline):
git submodule update --init --recursive

# Install dependencies (bun only - never use npm/yarn)
bun install

# Build the project (materializes the frontend third-party references from the submodules)
bun run build
```

> The frontend skill's brand / taste / ui-ux references are third-party content kept ONLY as pinned git submodules under `packages/shared-skills/upstreams/`. The repo contains zero committed copies; the build materializes them into `packages/shared-skills/skills/frontend/references/` (gitignored locally, shipped in the published package). `script/agent/setup.sh` runs the submodule init + materialize for you (both non-fatal, so an offline checkout still builds, just without the brand refs).

### Testing Your Changes Locally

After making changes, you can test your local build in OpenCode:

1. **Build the project**:

   ```bash
   bun run build
   ```

2. **Register the package root** in OpenCode v2 configuration:

   ```json
   {
     "plugins": ["file:///absolute/path/to/momo"]
   }
   ```

   Use an absolute path to this checkout. OpenCode loads the package's `./tui`
   export from the same registration. Remove duplicate installed momo or upstream
   entries before testing. See [the install guide](README.md#install-from-this-checkout).

3. **Restart OpenCode** and verify the native orchestrator and `momo_task` surface.
   For behavior changes, use the isolated `opencode-qa` skill and a built bundle;
   a local smoke test is not the release QA gate.

## Branching & Repository Rules

| Branch | Role |
| ------ | ---- |
| `main` | Stable, everyday-use snapshot and the GitHub default branch. Verified states are promoted from `dev`. |
| `dev` | Integration branch. All pull requests land on `dev` first; experimental or in-progress work stays on `dev` until verified. |

### Protection rules on `main`

The repository ruleset `protect-main` (active) applies to `refs/heads/main` with three rules:

| Rule | What it rejects |
| ---- | --------------- |
| `pull_request` | Direct pushes to `main`, including from repository admins. Changes to `main` must go through a pull request. |
| `non_fast_forward` | Force pushes. |
| `deletion` | Deleting the branch. |

> **Gotcha**: the repository default branch is `main`, so `gh pr create` without `--base` targets `main`. Feature PRs must pass `--base dev`; only maintainer promotion PRs (below) target `main`. Direct pushes to `main` fail with GH013.

### Promotion flow (maintainers)

When a `dev` state is verified (typecheck clean, `bun test` green, behavior live-verified), promote it to `main`:

```bash
gh pr create --repo <owner>/<repo> --base main --head dev --title "promote: <summary>"
```

Then merge that pull request. This is the only way `main` advances.

## Development Environment

`script/agent/setup.sh` is the single one-command bootstrap. It verifies Bun, Node, and git, warns if tmux is missing, runs `bun install`, initializes the frontend provenance submodules and materializes their references (both non-fatal so an offline checkout still builds), and builds when `dist/index.js` is missing or `OMO_AGENT_FORCE_BUILD=1` is set.

| Harness | Wiring |
| ------- | ------ |
| OpenCode (this plugin's own harness) | reads `AGENTS.md` + `CLAUDE.md` (a symlink); run `script/agent/setup.sh` directly |

`script/agent/qa-sandbox.sh` and `script/agent/qa-docker.sh` provide the isolated QA environments used by the QA skills.

## Credentials & Isolation

`.env.example` is the committed injection point. Copy it to `.env` (gitignored) once and fill in your keys:

- `ANTHROPIC_API_KEY`
- `OPENAI_API_KEY`
- `OPENCODE_SERVER_PASSWORD` (optional)

Both `setup.sh` and `qa-sandbox.sh` auto-source `.env`, so credentials are set once per machine and never prompted again.

For QA isolation, run:

```bash
source script/agent/qa-sandbox.sh
```

This exports an isolated, throwaway environment with its own `XDG_*` directories and a fresh `CODEX_HOME` under a `mktemp` directory. It also sets `OPENCODE_DISABLE_AUTOUPDATE=1` and `OPENCODE_DISABLE_MODELS_FETCH=1`. QA never reads or writes the host's real `~/.config/opencode` or `~/.codex`. This mirrors the conventions used by the `opencode-qa` and `codex-qa` skills.

For containerized environments, run `script/agent/qa-docker.sh` (isolated QA container) or set up your own container mounting this repo.

## Project Structure

The active OpenCode v2 entry is `packages/omo-opencode/src/index.ts`:

| Path | Responsibility |
| ---- | -------------- |
| `packages/omo-opencode/assets/native-agents/` | One owned markdown body per native role |
| `packages/omo-opencode/src/native-runtime/` | Task and consultation tools, caller identity, role policy and session bridge |
| `packages/omo-opencode/src/native-task/` | Durable tasks, scheduling, questions, delivery and recovery |
| `packages/omo-opencode/src/native-routing/` and `src/native-catalog/` | Jev decisions, candidate facts, model cards, research and ledgers |
| `packages/omo-opencode/src/native-mcp/` and `src/native-search/` | Project MCP controls and bundled LSP/ast-grep search |
| `packages/omo-opencode/src/cli/native-run/` and `src/v2/tui/` | Native CLI and TUI controls |
| `packages/*-core/` | Shared harness-neutral packages |
| `packages/omo-codex/`, `packages/omo-senpi/`, `packages/senpi-task/`, `packages/omo-native/` | Retained other adapters |

The older `src/agents/`, `src/hooks/`, `src/tools/`, `src/mcp/` and `src/plugin/`
wiring is retained history and other-adapter support. It is not the path to add a
native OpenCode v2 role or lifecycle action. Read [PROJECT_STATE.md](PROJECT_STATE.md)
and [NATIVE_V2_MIGRATION.md](NATIVE_V2_MIGRATION.md) before implementation.

## Development Workflow

### Build Commands

```bash
# Type check only
bun run typecheck

# Full build (ESM + TypeScript declarations + JSON schema)
bun run build

# Clean build output
bun run clean

# Rebuild from scratch
bun run clean && bun run build

# Build schema only (after modifying packages/omo-opencode/src/config/schema/)
bun run build:schema

# Run the root Bun test suite
bun test

# Run the Codex Light compatibility suite
bun run test:codex
```

Tests are co-located as `*.test.ts` files and follow a given/when/then style.

### Code Style & Conventions

| Convention       | Rule                                                                      |
| ---------------- | ------------------------------------------------------------------------- |
| Package Manager  | **Bun only** (`bun run`, `bun build`, `bunx`)                             |
| Types            | Use `bun-types`, not `@types/node`                                        |
| Directory Naming | kebab-case (`ast-grep/`, `claude-code-hooks/`)                            |
| File Operations  | Never use bash commands (mkdir/touch/rm) for file creation in code        |
| Tool Structure   | `index.ts` (barrel), `types.ts`, `constants.ts`, and concern-split implementation files named after what they do. Generic catch-all dump modules are banned (see `.omo/rules/file-size-architectural-smell.md`). |
| Hook Pattern     | `createXXXHook(deps)` function naming                                     |
| Exports          | Barrel pattern (`export * from "./module"` in index.ts)                   |

**Anti-Patterns (Do Not Do)**:

- Using npm/yarn instead of bun
- Using `@types/node` instead of `bun-types`
- Suppressing TypeScript errors with `as any`, `@ts-ignore`, `@ts-expect-error`
- Generic AI-generated comment bloat
- Direct `bun publish` (use GitHub Actions only)
- Local version modifications in `package.json`

## Making Changes

For an OpenCode v2 role, edit its owned body in
`packages/omo-opencode/assets/native-agents/` and the native registration/role policy
that makes it available. Inspect the actual registration and permissions first;
new names need an explicit role and tool boundary. Avoid adding a legacy agent
factory to `src/agents/` for native behavior.

For a task or consultation operation, update the native runtime/tool validator and
its versioned help together, then the durable task engine if state changes. Keep
caller identity derived from OpenCode context and exercise authorization at both
model-facing discovery and execution. For routing, follow the native
catalog/routing types and preserve unknown facts, caller selection and ledger
identity. For external MCPs, follow `src/native-mcp/` project policy and native
startup adoption; do not register a v1 built-in MCP as an alternate native path.

The old agent factories, hook composers, tool registries and MCP registration are
still relevant to retained legacy adapters. If changing those deliberately, check
that adapter's own `AGENTS.md` and tests. Their historical API steps are recorded in
Git history rather than presented as the default OpenCode contribution path here.

## QA Discipline

Any change to `packages/omo-opencode` (the OpenCode side) must be QA'd with the `opencode-qa` skill. Any change to `packages/omo-codex` (the Codex Light side) must be QA'd with the `codex-qa` skill. Any change to `packages/omo-senpi` or `packages/senpi-task` (the Senpi side) must be QA'd with the `senpi-qa` skill. Record QA evidence under `.omo/evidence/<date>-<slug>/`; live Senpi QA records it under `.omo/evidence/omo-senpi-adapter/<slug>/`, resolved by `.agents/skills/senpi-qa/scripts/resolve-evidence-dir.mjs`.

"It typechecks" or "`bun test` is green" is not QA. You must drive the real harness and record the observed behavior.

## Pull Request Process

1. **Fork** the repository and create your branch from `dev`
2. **Make changes** following the conventions above
3. **Build and test** locally:
   ```bash
   bun run typecheck  # Ensure no type errors
   bun run build      # Ensure build succeeds
   bun test           # Run the root test suite
   bun run test:codex # Run the Codex Light compatibility suite
   ```
4. **Test in OpenCode** using the local build method described above
5. **Commit** with clear, descriptive messages:
   - Use present tense ("Add feature" not "Added feature")
   - Reference issues if applicable ("Fix #123")
6. **Push** to your fork and create a Pull Request
7. **Describe** your changes clearly in the PR description

### PR Checklist

- [ ] PR targets `dev` (not `main`)
- [ ] typecheck + focused tests green
- [ ] Code follows project conventions
- [ ] `bun run typecheck` passes
- [ ] `bun run build` succeeds
- [ ] `bun test` passes
- [ ] `bun run test:codex` passes (if Codex-side changed)
- [ ] Tested locally with OpenCode
- [ ] QA evidence recorded under `.omo/evidence/` (if harness-connected changes)
- [ ] Updated documentation if needed (README, AGENTS.md)
- [ ] No version changes in `package.json`

## Publishing

**Important**: Publishing is handled exclusively through GitHub Actions.

- **Never** run `bun publish` directly (OIDC provenance issues)
- **Never** modify `package.json` version locally
- Maintainers use GitHub Actions workflow_dispatch:
  ```bash
  gh workflow run publish -f bump=patch  # or minor/major
  ```

## Getting Help

- **Project Knowledge**: Check `AGENTS.md` for detailed project documentation
- **Code Patterns**: Review existing implementations in `packages/omo-opencode/src/`
- **Issues**: Open an issue for bugs or feature requests
- **Discussions**: Start a discussion for questions or ideas

---

Thank you for contributing to Oh My OpenCode! Your efforts help make AI-assisted coding better for everyone.
