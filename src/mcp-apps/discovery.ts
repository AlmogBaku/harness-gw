import type { McpAppServer } from "./fallback"

/**
 * Which of a runtime's native MCP servers the gateway may dial itself, for
 * runtimes that keep no UI resources of their own. Each adapter reduces its
 * native entry to a `NativeMcpServer`; the reachability rule is shared.
 */

/** One native MCP server entry, reduced to what decides reachability. */
export type NativeMcpServer = {
  name: string
  /** On, and on the Streamable HTTP transport the gateway speaks. */
  dialable: boolean
  url?: string | null
}

/**
 * A dialable server's HTTP(S) URL. Credentials in its native entry are the
 * runtime's own and stay there: the gateway dials without them, since a server
 * may serve its views to anyone, and one that refuses has no view here.
 */
export function reachableUrl(server: NativeMcpServer): string | undefined {
  if (!server.dialable || !server.url) return
  try {
    const url = new URL(server.url)
    return url.protocol === "http:" || url.protocol === "https:"
      ? url.href
      : undefined
  } catch {
    return undefined
  }
}

/** Every native server by name, with a URL only where the gateway may dial it. */
export function mcpServersFromNative(
  servers: readonly NativeMcpServer[]
): McpAppServer[] {
  return servers.map((server) => {
    const url = reachableUrl(server)
    return { name: server.name, ...(url ? { url } : {}) }
  })
}
