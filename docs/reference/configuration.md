# Native OpenCode configuration

momo reads layered `~/.omo/omo.jsonc` and project `.omo/omo.jsonc` configuration. The active OpenCode settings live under `[opencode]`. See the [shared file format and layer precedence](omo-json.md). The former [v1 configuration reference](../archive/opencode-v1/configuration.md) describes retained keys that are not wired by the native entry.

```jsonc
{
  "[opencode]": {
    "manager": {
      "jev": { "confidence_threshold": 0.75 },
      "advisor_models": [
        { "providerID": "your-provider", "id": "your-advisor-model" }
      ]
    },
    "background_task": { "defaultConcurrency": 5 },
    "catalog": { "auto_research": false }
  }
}
```

Model IDs are examples, not bundled defaults. A configured advisor must be connected and pass the general pool. The default manager uses the public official `opencode/jev-1.13-free` binding; explicit paid and custom bindings require their own authentication. A manager failure or low confidence decision gives the caller eligible choices rather than silently selecting another model.

The native `[opencode]` loader accepts `default_run_agent`, `disabled_mcps`, `disabled_providers`, `disabled_tools`, `manager`, `background_task`, `mcp_policy`, `catalog` and certain retained connector settings. The [native config parser](../../packages/omo-opencode/src/native-runtime/native-config.ts) and its nested schemas are the field-level source of truth. Unknown or malformed controls can fail closed at routing boundaries. Avoid copying v1 agent/category model chains into a native setup; use `/models`, `/pool`, `/providers` and `/advisor-pool` for the current model choices.

The files under [docs/examples](../examples) show older v1 agent and category configuration. They are retained for migration context and are not native v2 presets.

`/mcp-policy` saves per-project modes: `off`, `on-demand`, or `always`. Native search defaults to always; managed external connectors default to on-demand. Runtime leases are transient and do not broaden role permissions. See [the README](../../README.md#code-search-and-retained-adapters) for adoption and removal details.
