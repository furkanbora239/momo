import { expect, test } from "bun:test"
import { createNativeFitAccess } from "./fit-access"

test("registry membership is independent of role policy and omits custom tool names", async () => {
  const access = createNativeFitAccess(async () => [{ id: "read" }, { id: "edit" }, { id: "private_tool" }])
  expect(await access("reviewer")).toMatchObject({ registeredToolSample: ["read", "edit"],
    rolePolicy: { read: "inherit", edit: "deny", shell: "deny", momo_task: "allow" } })
  expect(await access("worker")).toMatchObject({ registeredToolSample: ["read", "edit"],
    rolePolicy: { read: "inherit", edit: "allow", shell: "allow", momo_task: "deny" } })
})

test("unobserved registry is distinct from an observed empty sample", async () => {
  expect((await createNativeFitAccess(() => { throw Error("offline") })("worker")).registeredToolSample).toBeNull()
  expect((await createNativeFitAccess(async () => [])("worker")).registeredToolSample).toEqual([])
})
