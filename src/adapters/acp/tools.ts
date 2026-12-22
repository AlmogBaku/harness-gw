import { fromMcpServer } from "@agentclientprotocol/sdk/experimental/mcp-server"
import type { McpRequestHandler } from "@agentclientprotocol/sdk/experimental/v2/unstable"
import { McpServer } from "@modelcontextprotocol/server"
import { z } from "zod"

/** The tool server's name, which the agent's tool names carry. */
export const TOOL_SERVER_NAME = "harness-gw"

/** A path relative to the new Agent's home, with no `.` or `..` part. */
const HomePathSchema = z
  .string()
  .min(1)
  .max(512)
  .refine(
    (path) =>
      !path.includes("\\") &&
      !path.includes("\u0000") &&
      path
        .split("/")
        .every((part) => part !== "" && part !== "." && part !== ".."),
    "Give a path relative to the Agent's home, with no empty, `.` or `..` part"
  )

/**
 * What a creating Session sets on a new Agent: its name, description and
 * starting files. Anything else, such as an image, is refused.
 */
export const CreateAgentInputSchema = z.strictObject({
  name: z.string().trim().min(1).max(64),
  description: z.string().trim().max(1024).optional(),
  files: z
    .array(
      z.strictObject({
        path: HomePathSchema,
        content: z.string().max(512 * 1024),
      })
    )
    .max(64)
    .refine(
      (files) => new Set(files.map(({ path }) => path)).size === files.length,
      "Give each file once"
    )
    .default([]),
})
export type CreateAgentInput = z.output<typeof CreateAgentInputSchema>

/** A refusal the calling agent reads as the tool's answer. */
export class ToolRefusal extends Error {
  override name = "ToolRefusal"
}

const DESCRIPTION = [
  "Create a new Agent: a sandbox of its own, from the operator's template.",
  "The person in this Session approves each call.",
  "Give its name, a one-line description, and its starting files at paths",
  "relative to its home: CLAUDE.md for its instructions, .claude/settings.json",
  "for its permissions, .claude/agents/ and .claude/skills/ for its custom",
  "agents and skills.",
].join(" ")

/**
 * The gateway's tools for one Session, as an MCP-over-ACP handler. Each
 * request gets a fresh MCP server, as MCP 2026-07-28 serves statelessly.
 */
export function toolServer(
  createAgent: (input: CreateAgentInput, signal: AbortSignal) => Promise<string>
): McpRequestHandler {
  return async (context) => {
    const tools = fromMcpServer(() => {
      const server = new McpServer({ name: TOOL_SERVER_NAME, version: "1.0.0" })
      server.registerTool(
        "create_agent",
        {
          title: "Create Agent",
          description: DESCRIPTION,
          inputSchema: CreateAgentInputSchema,
        },
        async (input) => {
          try {
            const text = await createAgent(input, context.signal)
            return { content: [{ type: "text", text }] }
          } catch (error) {
            const text =
              error instanceof ToolRefusal
                ? error.message
                : "The Agent could not be created."
            return { isError: true, content: [{ type: "text", text }] }
          }
        }
      )
      return server
    })
    try {
      return await tools.handler(context)
    } finally {
      await tools.close()
    }
  }
}
