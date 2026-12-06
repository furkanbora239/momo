import { expect, test } from "bun:test"
import { selectableReasoningVariants } from "./reasoning-variants"

test("only exposes unambiguous native effort controls, never arbitrary provider overrides", () => {
  expect(selectableReasoningVariants([
    { id: "low", settings: { reasoningEffort: "low", reasoningSummary: "auto", include: ["reasoning.encrypted_content"] } },
    { id: "high", settings: { thinkingConfig: { thinkingLevel: "high", includeThoughts: true } } },
    { id: "fast", settings: { reasoningEffort: "low" } }, { id: "max" },
    { id: "medium", settings: { reasoningEffort: "medium", custom: true } },
    { id: "xhigh", settings: { reasoningEffort: "xhigh" }, headers: { fixture: "value" } },
    { id: "minimal", settings: { reasoningEffort: "minimal" } }, { id: "minimal", body: { custom: true } },
  ])).toEqual(["low", "high"])
})
