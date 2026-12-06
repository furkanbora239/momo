import { registerNativeMcpControl } from "./native-mcp"
import { Plugin } from "@opencode/plugin"
import { installOwnedAgents } from "./native-runtime/agents/owned-agents"
import { registerNativePermissions } from "./native-runtime/permission-policy"
import { nativeAgentPermissions } from "./native-runtime/role-policy"
import { ownedAgentID } from "./native-runtime/role-policy"
import { registerNativeTools } from "./native-runtime/task-tools"
import { registerCustomProviders } from "./native-runtime/custom-providers"

export const omoPlugin = Plugin.define({
  id: "oh-my-openagent",
  async setup(ctx) {
    const agents = installOwnedAgents()
    const activeOwnedIDs = new Set(agents.owned)
    const disposeMcp = await registerNativeMcpControl(ctx, activeOwnedIDs)
    await ctx.agent.reload()
    await ctx.agent.transform((editor) => {
      for (const id of agents.owned) {
        const agent = editor.get(id)
        const role = ownedAgentID(id)
        if (agent && role) editor.update(id, (value) => { value.permissions = nativeAgentPermissions(role) })
      }
      if (agents.owned.includes("momo-orchestrator")) editor.default("momo-orchestrator")
    })
    const disposePermissions = await registerNativePermissions(ctx, activeOwnedIDs)
    const disposeCustomProviders = await registerCustomProviders(ctx)
    const native = await registerNativeTools(ctx, activeOwnedIDs)
    if (agents.conflicts.length > 0) console.warn("momo native agent file conflicts", agents.conflicts)
    return async () => {
      await native.dispose()
      await disposeCustomProviders()
      await disposePermissions()
      await disposeMcp()
    }
  },
})

export default omoPlugin

export type {
  AgentName,
  AgentOverrideConfig,
  AgentOverrides,
  BuiltinCommandName,
  HookName,
  McpName,
  OhMyOpenCodeConfig,
} from "./config"

export type { ConfigLoadError } from "./shared/config-errors"
