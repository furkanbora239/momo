import type { NativeFitAccess } from "../native-routing/jev-manager-selection"
import { nativeAgentPermissions, nativeActionEffect } from "./role-policy"

// Only builtin or owned names. Never send arbitrary project tool names,
// descriptions, path rules or the parent session's context as child access.
const sample = ["read", "glob", "grep", "shell", "edit", "momo_task", "momo_consult"] as const

export function createNativeFitAccess(list: () => Promise<readonly { id: string }[]>): NativeFitAccess {
  return async role => {
    const agent = `momo-${role}` as const
    const rules = nativeAgentPermissions(agent)
    const rolePolicy = Object.fromEntries(sample.map(name => [name, nativeActionEffect(agent, name) ??
      rules.find(rule => rule.action === name)?.effect ?? "inherit"]))
    const registered = await Promise.resolve().then(list).then(rows => new Set(rows.map(row => row.id)), () => undefined)
    return { rolePolicy, registeredToolSample: registered ? sample.filter(name => registered.has(name)) : null }
  }
}
