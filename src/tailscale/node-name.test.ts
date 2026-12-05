import { describe, expect, it } from "vitest"

import { defaultNodeName } from "./node-name"

describe("default node name", () => {
  it.each([
    ["a plain hostname", "gateway", "gateway-harness-gw"],
    [
      "a fully qualified hostname",
      "Build-01.example.com",
      "build-01-harness-gw",
    ],
    [
      "characters outside a DNS label",
      "Dana's_MacBook Pro",
      "dana-s-macbook-pro-harness-gw",
    ],
    ["dashes at either end", "--box--", "box-harness-gw"],
    ["a container id", "3f2a9c1b7d4e", "3f2a9c1b7d4e-harness-gw"],
    [
      "a hostname of 70 characters",
      "a".repeat(70),
      `${"a".repeat(52)}-harness-gw`,
    ],
    [
      "a long hostname cut at a dash",
      `${"a".repeat(51)}-bbbb`,
      `${"a".repeat(51)}-harness-gw`,
    ],
    ["a hostname that leaves nothing", "...", "harness-gw"],
    ["an empty hostname", "", "harness-gw"],
  ])("names %s", (_, machineHostname, expected) => {
    const name = defaultNodeName(machineHostname)
    expect(name).toBe(expected)
    expect(name).toMatch(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u)
  })
})
