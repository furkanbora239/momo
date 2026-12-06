# Model selection in OpenCode v2

Choose the orchestrator's model with OpenCode's `/models` control. Native momo does not pin a model family in its agent files. Delegated workers and departments are routed from models available to the current OpenCode installation, filtered by momo's pool and provider controls.

Use `/pool` to allow or restrict delegated models, `/providers` to control provider eligibility, and `/advisor-pool` to choose consultation models. A valid empty general pool allows all eligible models; an empty advisor pool disables consultation. Advisor models must also pass the general pool and current provider checks. The [README](../../README.md#configuration-and-cost-controls) describes persisted controls and price evidence.

In this checkout, `/momo-profile` selects a saved project routing profile and `/momo-routing` edits its decision model and worker pool. The `/pool`, `/providers` and `/advisor-pool` shortcuts open related routing controls. Switching profiles affects later admissions, not work already running or the current chat's `/models` choice.

The manager considers task class, native role, catalog knowledge, verified endpoint prices and observed outcomes. Missing price or ability remains unknown. Where evidence is insufficient, it offers eligible choices to the caller instead of silently substituting a model. A choice applies to the existing decision ticket and is rechecked against current availability.

The [v1 model matching guide](../archive/opencode-v1/agent-model-matching.md) contains fixed model chains and category mappings for the retired OpenCode path. Do not use those chains to configure the native runtime. For current fields, see the [configuration reference](../reference/configuration.md).
