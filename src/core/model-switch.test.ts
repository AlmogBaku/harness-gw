import { describe, expect, it } from "vitest"

import { switchedModels } from "./model-switch"

const CATALOG = {
  selectedId: "sonnet",
  effortId: "high",
  options: [{ id: "sonnet", label: "Sonnet", group: "Anthropic" }],
}
const BEDROCK = '["bedrock","global.anthropic.claude-sonnet"]'

describe("a model switch reported mid-turn", () => {
  it("leads the options under the name the adapter gave a model the catalog lacks", () => {
    expect(
      switchedModels(CATALOG, {
        id: BEDROCK,
        label: "global.anthropic.claude-sonnet",
        group: "bedrock",
      })
    ).toEqual({
      selectedId: BEDROCK,
      effortId: "high",
      options: [
        {
          id: BEDROCK,
          label: "global.anthropic.claude-sonnet",
          group: "bedrock",
        },
        ...CATALOG.options,
      ],
    })
  })

  it.each([
    [
      "a listed model",
      { id: "sonnet", label: "Other", group: "Other" },
      "sonnet",
    ],
    ["an unnamed model", { id: BEDROCK }, BEDROCK],
  ])("selects %s and adds no option", (_case, change, selectedId) => {
    expect(switchedModels(CATALOG, change)).toEqual({
      ...CATALOG,
      selectedId,
    })
  })

  it("leaves the catalog as it is without a switch", () => {
    expect(switchedModels(CATALOG, undefined)).toBe(CATALOG)
  })
})
