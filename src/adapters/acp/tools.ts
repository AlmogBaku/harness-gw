import { fromMcpServer } from "@agentclientprotocol/sdk/experimental/mcp-server"
import type { McpRequestHandler } from "@agentclientprotocol/sdk/experimental/v2/unstable"
import { McpServer } from "@modelcontextprotocol/server"
import { z } from "zod"

import { nextRun } from "./schedules"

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

/** A custom agent of the Agent's own, by the name its `agent` option lists. */
const CustomAgentSchema = z.string().trim().min(1).max(128)

/** Whether `make` returns rather than throws. */
function accepts(make: () => unknown) {
  try {
    make()
    return true
  } catch {
    return false
  }
}

/** What a Session adds as a schedule of its own Agent. */
export const CreateScheduleInputSchema = z
  .strictObject({
    cron: z.string().trim(),
    timezone: z.string(),
    title: z.string().trim().min(1).max(120),
    prompt: z.string().trim().min(1).max(4000),
    agent: CustomAgentSchema.optional(),
  })
  .refine(
    (schedule) => accepts(() => nextRun(schedule, new Date())),
    "Give five cron fields (minute, hour, day of month, month, day of week) and an IANA timezone, such as Europe/London"
  )
export type CreateScheduleInput = z.output<typeof CreateScheduleInputSchema>

export const DeleteScheduleInputSchema = z.strictObject({
  id: z.string().min(1).max(64),
})
export type DeleteScheduleInput = z.output<typeof DeleteScheduleInputSchema>

/** What a Session opens as a new Session of its own Agent. */
export const OpenSessionInputSchema = z.strictObject({
  title: z.string().trim().min(1).max(120),
  prompt: z.string().trim().min(1).max(65_536),
  agent: CustomAgentSchema.optional(),
})
export type OpenSessionInput = z.output<typeof OpenSessionInputSchema>

/** A refusal the calling agent reads as the tool's answer. */
export class ToolRefusal extends Error {
  override name = "ToolRefusal"
}

/** What the gateway's tools do for one Session; a tool left out is not served. */
export type GatewayTools = Readonly<{
  createAgent?: (
    input: CreateAgentInput,
    signal: AbortSignal
  ) => Promise<string>
  createSchedule?: (input: CreateScheduleInput) => Promise<string>
  listSchedules?: () => Promise<string>
  deleteSchedule?: (input: DeleteScheduleInput) => Promise<string>
  openSession?: (input: OpenSessionInput) => Promise<string>
}>

const CREATE_AGENT = [
  "Create a new Agent: a sandbox of its own, from the operator's template.",
  "The person in this Session approves each call.",
  "Give its name, a one-line description, and its starting files at paths",
  "relative to its home: CLAUDE.md for its instructions, .claude/settings.json",
  "for its permissions, .claude/agents/ and .claude/skills/ for its custom",
  "agents and skills.",
].join(" ")

const CREATE_SCHEDULE = [
  "Add a schedule to this Agent. At each time of the cron expression, the",
  "gateway opens a new Session on this Agent, titled with the title and the",
  "run's date and time, and sends the prompt as its first message. Give five",
  "cron fields (minute, hour, day of month, month, day of week) and the IANA",
  "timezone they are read in. Name a custom agent to run each Session as it.",
  "A time at which the gateway is not running is skipped.",
].join(" ")

const OPEN_SESSION = [
  "Open a new Session on this Agent with a title, and send the prompt as its",
  "first message. The person finds it in their Session list and continues it",
  "there. Name a custom agent to run the Session as it.",
].join(" ")

/** The tool's answer: the text it resolves to, else its refusal or `failure`. */
async function answer(run: () => Promise<string>, failure: string) {
  try {
    return { content: [{ type: "text" as const, text: await run() }] }
  } catch (error) {
    const text = error instanceof ToolRefusal ? error.message : failure
    return { isError: true, content: [{ type: "text" as const, text }] }
  }
}

/**
 * The gateway's tools for one Session, as an MCP-over-ACP handler. Each
 * request gets a fresh MCP server, as MCP 2026-07-28 serves statelessly.
 */
export function toolServer(tools: GatewayTools): McpRequestHandler {
  const {
    createAgent,
    createSchedule,
    listSchedules,
    deleteSchedule,
    openSession,
  } = tools
  return async (context) => {
    const served = fromMcpServer(() => {
      const server = new McpServer({ name: TOOL_SERVER_NAME, version: "1.0.0" })
      if (createAgent)
        server.registerTool(
          "create_agent",
          {
            title: "Create Agent",
            description: CREATE_AGENT,
            inputSchema: CreateAgentInputSchema,
          },
          (input) =>
            answer(
              () => createAgent(input, context.signal),
              "The Agent could not be created."
            )
        )
      if (createSchedule)
        server.registerTool(
          "create_schedule",
          {
            title: "Create schedule",
            description: CREATE_SCHEDULE,
            inputSchema: CreateScheduleInputSchema,
          },
          (input) =>
            answer(
              () => createSchedule(input),
              "The schedule could not be saved."
            )
        )
      if (listSchedules)
        server.registerTool(
          "list_schedules",
          {
            title: "List schedules",
            description: "List this Agent's schedules, each with its next run.",
            inputSchema: z.strictObject({}),
          },
          () =>
            answer(() => listSchedules(), "The schedules could not be read.")
        )
      if (deleteSchedule)
        server.registerTool(
          "delete_schedule",
          {
            title: "Delete schedule",
            description: "Delete one of this Agent's schedules, by its id.",
            inputSchema: DeleteScheduleInputSchema,
          },
          (input) =>
            answer(
              () => deleteSchedule(input),
              "The schedule could not be deleted."
            )
        )
      if (openSession)
        server.registerTool(
          "open_session",
          {
            title: "Open Session",
            description: OPEN_SESSION,
            inputSchema: OpenSessionInputSchema,
          },
          (input) =>
            answer(() => openSession(input), "The Session could not be opened.")
        )
      return server
    })
    try {
      return await served.handler(context)
    } finally {
      await served.close()
    }
  }
}
