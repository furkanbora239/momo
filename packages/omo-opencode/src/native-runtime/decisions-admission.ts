// MODIFIED: momo binds each Decisions request to the selected local profile.
import { NativeJevAdmissionError } from "@oh-my-opencode/decision-core"
import type { Plugin } from "@opencode/plugin"
import { createOpenAIDecisionsBackend } from "../native-routing/openai-decisions"
import { openAIDecisionBinding } from "../native-routing/jev-billing-binding"
import type { NativeJev, NativeJevRequest, NativeJevCallAudit } from "../native-routing/types"
import { assertDecisionsAvailable, nativeOpenAIDecisionsKey } from "./jev-credentials"
import type { createNativeModelAdmission } from "./model-admission"
import { isAccountSource, type createRoutingProfileStore } from "./routing-profile"

export function createProfileDecisionsBackend(ctx: Pick<Plugin.Context, "integration" | "provider">,
  profiles: Pick<ReturnType<typeof createRoutingProfileStore>, "read" | "current">,
  admission: Pick<ReturnType<typeof createNativeModelAdmission>, "beforeRoutingRequest">): NativeJev {
  const { revision } = profiles.read()
  const policy = profiles.current()?.decision
  function assertCurrent() {
    if (profiles.read().revision !== revision) throw new NativeJevAdmissionError("The routing profile changed before the OpenAI Decisions request")
  }
  let admittedKey: string | undefined
  function bound(request: NativeJevRequest, audit?: NativeJevCallAudit, effort = false) {
    assertCurrent()
    if (policy?.kind !== "openai-decisions") throw new NativeJevAdmissionError("The active profile no longer uses OpenAI Decisions")
    const backend = createOpenAIDecisionsBackend({
      async getApiKey() {
        assertCurrent()
        const key = await nativeOpenAIDecisionsKey(ctx, process.env, policy)
        assertCurrent()
        if (effort && admittedKey !== key) throw new NativeJevAdmissionError("The OpenAI Decisions credential changed after routing")
        if (!effort) admittedKey = key
        return key
      },
      async beforeRequest() {
        await admission.beforeRoutingRequest(request, "openai", isAccountSource(policy.source))
        assertCurrent()
      },
    })
    const guarded: NativeJevCallAudit = {
      async beforeRequest(binding) {
        // Admission refreshed the worker/provider policy after key resolution.
        // A disconnect in that interval invalidates the already resolved key.
        if (isAccountSource(policy.source)) await assertDecisionsAvailable(ctx, policy)
        assertCurrent()
        await audit?.beforeRequest(binding)
        assertCurrent()
      },
      recordAttempt: attempt => audit?.recordAttempt(attempt),
    }
    return { backend, guarded }
  }
  return {
    billingBinding: openAIDecisionBinding,
    choose(request, audit) {
      const { backend, guarded } = bound(request, audit)
      return backend.choose(request, guarded)
    },
    chooseEffort(request, selected, threshold, audit) {
      const { backend, guarded } = bound(request, audit, true)
      return backend.chooseEffort(request, selected, threshold, guarded)
    },
  }
}
