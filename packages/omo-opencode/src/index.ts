import { registerNativeMcpControl } from "./native-mcp"
import { Plugin } from "@opencode/plugin"
import { installOwnedAgents, matchesOwnedAgent } from "./native-runtime/agents/owned-agents"
import { registerNativePermissions } from "./native-runtime/permission-policy"
import { nativeAgentPermissions } from "./native-runtime/role-policy"
import { ownedAgentID } from "./native-runtime/role-policy"
import { registerNativeTools } from "./native-runtime/task-tools"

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
        if (agent && role && matchesOwnedAgent({ id, system: agent.system, mode: agent.mode })) editor.update(id, (value) => { value.permissions = nativeAgentPermissions(role) })
      }
      const root = editor.get("momo-orchestrator")
      if (agents.owned.includes("momo-orchestrator") && root && matchesOwnedAgent({ id: "momo-orchestrator", system: root.system, mode: root.mode })) editor.default("momo-orchestrator")
    })
    const disposePermissions = await registerNativePermissions(ctx, activeOwnedIDs)
    const native = await registerNativeTools(ctx, activeOwnedIDs)
    if (agents.conflicts.length > 0) console.warn("momo native agent file conflicts", agents.conflicts)
    return async () => {
      await native.dispose()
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
