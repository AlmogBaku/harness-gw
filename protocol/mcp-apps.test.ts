import { describe, expect, it } from "vitest"

import {
  appliedMcpAppCsp,
  isMcpAppCspDomain,
  isMcpAppFramingOrigin,
  isMcpAppPolicyOrigin,
  MCP_APP_BUNDLED_PAGE_ORIGIN,
  mcpAppSandboxPolicy,
  type McpUiCsp,
} from "./mcp-apps"

const PAGE = "https://aos.example.invalid"
const LOOPBACK_PAGE = "http://127.0.0.1:3000"
const SANDBOX = "https://sandbox.example.invalid"
/** A page origin reached by name and on loopback, and its sandbox origin. */
const ORIGINS = {
  frameAncestors: [PAGE, LOOPBACK_PAGE],
  sandboxOrigin: SANDBOX,
}
const FILE = `${PAGE}/api/v1/agents/a/sessions/s/tool-calls/c/app/files/path`
const DIRECTIVES = [
  "default-src",
  "script-src",
  "style-src",
  "img-src",
  "font-src",
  "media-src",
  "connect-src",
  "worker-src",
  "frame-src",
  "base-uri",
  "object-src",
  "form-action",
  "frame-ancestors",
]

/** A policy's sources by directive name. */
function directives(policy: string): Record<string, string[]> {
  return Object.fromEntries(
    policy.split("; ").map((directive) => {
      const [name, ...values] = directive.split(" ")
      return [name, values]
    })
  )
}

describe("MCP App sandbox policy", () => {
  it("widens the default policy by the view's declared domains and its own files, framed only by the host's pages", () => {
    expect(
      mcpAppSandboxPolicy({
        ...ORIGINS,
        csp: {
          connectDomains: ["https://api.example.invalid"],
          resourceDomains: ["https://cdn.example.invalid"],
        },
        fileLocations: [`${FILE}?token=p`],
      })
    ).toBe(
      [
        "default-src 'none'",
        "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' https://cdn.example.invalid",
        "style-src 'self' 'unsafe-inline' https://cdn.example.invalid",
        "img-src 'self' data: https://cdn.example.invalid",
        "font-src 'self' data: https://cdn.example.invalid",
        `media-src 'self' data: https://cdn.example.invalid ${FILE}`,
        `connect-src https://api.example.invalid ${FILE}`,
        "worker-src 'self' blob: data:",
        "frame-src 'none'",
        "base-uri 'none'",
        "object-src 'none'",
        "form-action 'none'",
        `frame-ancestors ${PAGE} ${LOOPBACK_PAGE}`,
      ].join("; ")
    )
  })

  it.each([
    ["a second directive", `${PAGE}; frame-ancestors *`],
    ["a second source", `${PAGE} https://evil.example.invalid`],
    ["a quoted keyword", "'self'"],
    ["a quoted origin", `"${PAGE}"`],
    ["a path", `${PAGE}/workspace`],
    ["a trailing slash", `${PAGE}/`],
    ["a default port", `${PAGE}:443`],
    ["capitals", "https://AOS.example.invalid"],
    ["a host URL admits but CSP cannot name", "https://aos;x.example.invalid"],
    ["an IPv6 literal", "http://[::1]:3000"],
    ["a wildcard", "*"],
    ["the opaque origin", "null"],
    ["a socket origin", "wss://aos.example.invalid"],
    // Only the bundled pages' exact origin frames, none spelled like it.
    ["another app's origin", "tauri://evil"],
    ["another scheme on the bundled pages' host", "foo://localhost"],
    [
      "the bundled pages' origin with a slash",
      `${MCP_APP_BUNDLED_PAGE_ORIGIN}/`,
    ],
    [
      "the bundled pages' origin with a port",
      `${MCP_APP_BUNDLED_PAGE_ORIGIN}:1`,
    ],
    ["the bundled pages' origin in capitals", "TAURI://LOCALHOST"],
  ])("refuses %s as a framing page or the sandbox origin", (_, origin) => {
    expect(isMcpAppFramingOrigin(origin)).toBe(false)
    expect(isMcpAppPolicyOrigin(origin)).toBe(false)
    expect(() =>
      mcpAppSandboxPolicy({
        frameAncestors: [PAGE, origin],
        sandboxOrigin: SANDBOX,
      })
    ).toThrow(origin)
    expect(() =>
      mcpAppSandboxPolicy({ frameAncestors: [PAGE], sandboxOrigin: origin })
    ).toThrow(origin)
  })

  it("lets the bundled pages' origin frame the sandbox and nothing more: no sandbox, file location, or host of its own", () => {
    const origins = {
      frameAncestors: [PAGE, MCP_APP_BUNDLED_PAGE_ORIGIN],
      sandboxOrigin: SANDBOX,
    }
    // `URL` reads the bundled origin's host as `localhost`, which it is not.
    const csp = { connectDomains: ["http://localhost"] }

    const policy = directives(
      mcpAppSandboxPolicy({
        ...origins,
        csp,
        fileLocations: [
          `${FILE}?token=p`,
          `${MCP_APP_BUNDLED_PAGE_ORIGIN}/a.pdf`,
        ],
      })
    )

    expect(isMcpAppFramingOrigin(MCP_APP_BUNDLED_PAGE_ORIGIN)).toBe(true)
    expect(isMcpAppPolicyOrigin(MCP_APP_BUNDLED_PAGE_ORIGIN)).toBe(false)
    expect(policy["frame-ancestors"]).toEqual(origins.frameAncestors)
    expect(policy["media-src"]).toEqual(["'self'", "data:", FILE])
    expect(policy["connect-src"]).toEqual(["http://localhost", FILE])
    expect(appliedMcpAppCsp({ ...origins, csp })).toEqual(csp)
    expect(() =>
      mcpAppSandboxPolicy({
        frameAncestors: [PAGE],
        sandboxOrigin: MCP_APP_BUNDLED_PAGE_ORIGIN,
      })
    ).toThrow(MCP_APP_BUNDLED_PAGE_ORIGIN)
  })

  it("refuses a sandbox origin that is one of the framing pages', as the spec requires", () => {
    for (const sandboxOrigin of ORIGINS.frameAncestors) {
      expect(isMcpAppPolicyOrigin(sandboxOrigin)).toBe(true)
      expect(() => mcpAppSandboxPolicy({ ...ORIGINS, sandboxOrigin })).toThrow(
        sandboxOrigin
      )
      expect(() => appliedMcpAppCsp({ ...ORIGINS, sandboxOrigin })).toThrow(
        sandboxOrigin
      )
    }
  })

  it("applies only the declared domains the shared rule admits, never one naming a framing page's or the sandbox's host", () => {
    const csp = {
      connectDomains: [
        "https://api.example.invalid",
        "https://API.example.invalid",
        "wss://live.example.invalid",
        "http://127.0.0.1:4100",
        // The shared rule refuses these two.
        "http://api.example.invalid",
        "https://api.example.invalid; script-src *",
        // These name a framing page or the sandbox, however spelled.
        "wss://aos.example.invalid",
        "https://aos.example.invalid:443",
        "ws://127.0.0.1:3000",
        SANDBOX,
      ],
      resourceDomains: [
        "https://cdn.example.invalid",
        "https://*.tiles.example.invalid",
        "https://cdn.example.invalid/scripts",
        SANDBOX,
      ],
      frameDomains: [PAGE],
      baseUriDomains: [`${SANDBOX}:443`],
    }

    const applied = {
      connectDomains: [
        "https://api.example.invalid",
        "wss://live.example.invalid",
        "http://127.0.0.1:4100",
      ],
      resourceDomains: [
        "https://cdn.example.invalid",
        "https://*.tiles.example.invalid",
      ],
    }
    expect(appliedMcpAppCsp({ ...ORIGINS, csp })).toEqual(applied)
    const policy = directives(mcpAppSandboxPolicy({ ...ORIGINS, csp }))
    expect(policy["connect-src"]).toEqual(applied.connectDomains)
    expect(policy["script-src"]).toEqual([
      "'self'",
      "'unsafe-inline'",
      "'wasm-unsafe-eval'",
      ...applied.resourceDomains,
    ])
    expect(policy["frame-src"]).toEqual(["'none'"])
    expect(policy["base-uri"]).toEqual(["'none'"])
    expect(
      appliedMcpAppCsp({ ...ORIGINS, csp: { frameDomains: [PAGE] } })
    ).toBeUndefined()
  })

  it("names a file only by its exact path on a framing page's origin, CSP syntax encoded, and drops every other location", () => {
    const kept = [
      FILE,
      `${LOOPBACK_PAGE}/files/r%C3%A9sum%C3%A9.pdf`,
      `${PAGE}/files/a%2Fb.pdf`,
      `${FILE}%3B%20frame-ancestors%20*`,
      `${FILE}%20https%3A//evil.example.invalid`,
      `${FILE}%2C`,
      `${PAGE}/files/it%27s.pdf`,
      `${PAGE}/files/%22q%22.pdf`,
    ]

    const policy = mcpAppSandboxPolicy({
      ...ORIGINS,
      fileLocations: [
        `${FILE}?token=p#page=2`,
        `${LOOPBACK_PAGE}/files/résumé.pdf`,
        `${PAGE}/files/a%2Fb.pdf`,
        // CSP syntax, which reaches the header only encoded.
        `${FILE}; frame-ancestors *`,
        `${FILE} https://evil.example.invalid`,
        `${FILE},`,
        `${PAGE}/files/it's.pdf`,
        `${PAGE}/files/"q".pdf`,
        // No file on a framing page's origin.
        "https://files.invalid/report.pdf",
        `${SANDBOX}/report.pdf`,
        `${PAGE}/`,
        `${PAGE}/files/`,
        `blob:${PAGE}/1f0c`,
        "/api/v1/agents/a/sessions/s/tool-calls/c/app/files/path",
        `${PAGE}/files/%E0%A4%A.pdf`,
      ],
    })

    expect(
      policy.split("; ").map((directive) => directive.split(" ")[0])
    ).toEqual(DIRECTIVES)
    const named = directives(policy)
    expect(named["connect-src"]).toEqual(kept)
    expect(named["media-src"]).toEqual(["'self'", "data:", ...kept])
    expect(named["frame-ancestors"]).toEqual(ORIGINS.frameAncestors)
  })
})

describe("MCP App CSP domain rule", () => {
  it.each<[keyof McpUiCsp, string, boolean]>([
    // Loaded resources: https hosts, one leading wildcard label, a port.
    ["resourceDomains", "https://api.example.com", true],
    ["resourceDomains", "https://*.Example.com", true],
    ["resourceDomains", "https://api.example.com:8443", true],
    ["resourceDomains", "http://api.example.com", false],
    ["resourceDomains", "https://api.example.com/path", false],
    ["resourceDomains", "https://user@example.com", false],
    ["resourceDomains", "https://*", false],
    ["resourceDomains", "*", false],
    ["resourceDomains", "https://a.*.example.com", false],
    ["resourceDomains", "'unsafe-eval'", false],
    ["resourceDomains", "https://api.example.com; script-src *", false],
    // Connections: https and wss, and plain text only to loopback.
    ["connectDomains", "https://api.example.com", true],
    ["connectDomains", "wss://live.example.com", true],
    ["connectDomains", "wss://*.example.com", true],
    ["connectDomains", "wss://live.example.com:8443", true],
    ["connectDomains", "http://127.0.0.1", true],
    ["connectDomains", "http://127.0.0.1:8080", true],
    ["connectDomains", "http://localhost:3000", true],
    ["connectDomains", "ws://localhost", true],
    ["connectDomains", "ws://app.localhost:5173", true],
    ["connectDomains", "http://*.localhost", true],
    ["connectDomains", "ws://[::1]:9000", false],
    ["connectDomains", "http://api.example.com", false],
    ["connectDomains", "ws://live.example.com", false],
    ["connectDomains", "http://127.0.0.2", false],
    ["connectDomains", "http://localhost.example.com", false],
    ["connectDomains", "http://127.0.0.1.example.com", false],
    ["connectDomains", "ws://localhost:3000/path", false],
    ["connectDomains", "http://user@localhost", false],
    ["connectDomains", "ftp://localhost", false],
    // Frames stay on https, whatever a connection may use.
    ["frameDomains", "wss://live.example.com", false],
    ["frameDomains", "http://localhost:3000", false],
  ])("%s admits %s: %s", (list, value, admitted) => {
    expect(isMcpAppCspDomain(list, value)).toBe(admitted)
  })
})
