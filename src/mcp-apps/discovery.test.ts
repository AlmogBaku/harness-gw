import { describe, expect, it } from "vitest"

import { mcpServersFromNative } from "./discovery"

describe("mcpServersFromNative", () => {
  it("gives a server a URL only where the gateway may dial it", () => {
    const server = {
      dialable: true,
      url: "https://apps.example.test/mcp",
    }
    const servers = mcpServersFromNative([
      { ...server, name: "open" },
      { ...server, name: "off", dialable: false },
      { ...server, name: "file-url", url: "file:///tmp/mcp.sock" },
    ])

    expect(servers).toEqual([
      { name: "open", url: "https://apps.example.test/mcp" },
      { name: "off" },
      { name: "file-url" },
    ])
  })
})
