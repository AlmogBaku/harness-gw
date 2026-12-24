import type {
  SessionConfigOption,
  SessionConfigSelectOption,
} from "@agentclientprotocol/sdk/experimental/v2/unstable"

import {
  SessionModelsResponseSchema,
  SessionSettingSchema,
  type SessionModelsResponse,
  type SessionModelUpdateRequest,
  type SessionSetting,
} from "../../../protocol"
import { AcpRuntimeError } from "./failures"

/** ACP's categories for the model and its reasoning effort. */
const MODEL_CATEGORY = "model"
const EFFORT_CATEGORY = "thought_level"
/** The gateway's own ids for those two, which no setting may reuse. */
const RESERVED_IDS: ReadonlySet<string> = new Set(["model", "thought_level"])
const MAX_SETTINGS = 32

type Select = Extract<SessionConfigOption, { type: "select" }>
type Flag = Extract<SessionConfigOption, { type: "boolean" }>

/** One config option written as `session/set_config_option` takes it. */
export type ConfigWrite = Readonly<
  | { configId: string; type: "id"; value: string }
  | { configId: string; type: "boolean"; value: boolean }
>

function isSelect(option: SessionConfigOption): option is Select {
  return option.type === "select"
}

function isFlag(option: SessionConfigOption): option is Flag {
  return option.type === "boolean"
}

/** A select's choices, its groups flattened, each with its group's name. */
function choicesOf(select: Select) {
  const choices: (SessionConfigSelectOption & { group?: string })[] = []
  for (const entry of select.options as unknown[]) {
    const group = entry as {
      name?: string
      options?: SessionConfigSelectOption[]
    }
    if (Array.isArray(group.options))
      for (const option of group.options)
        choices.push({
          ...option,
          ...(group.name ? { group: group.name } : {}),
        })
    else choices.push(entry as SessionConfigSelectOption)
  }
  return choices
}

function categoryOf(option: SessionConfigOption, category: string) {
  return isSelect(option) && option.category === category ? option : undefined
}

function described(description: string | null | undefined) {
  return description ? { description: description.slice(0, 1_024) } : {}
}

/** An option the agent offers beyond the model and effort, as a setting. */
function settingOf(option: SessionConfigOption): SessionSetting | undefined {
  if (RESERVED_IDS.has(option.configId)) return undefined
  const common = {
    configId: option.configId,
    name: option.name.slice(0, 256) || option.configId,
    ...described(option.description),
    ...(option.category ? { category: option.category } : {}),
  }
  const setting = isFlag(option)
    ? { type: "boolean", ...common, currentValue: option.currentValue }
    : isSelect(option)
      ? {
          type: "select",
          ...common,
          currentValue: option.currentValue,
          options: choicesOf(option).map((choice) => ({
            value: choice.value,
            name: choice.name.slice(0, 256) || choice.value,
            ...described(choice.description),
          })),
        }
      : undefined
  const parsed = SessionSettingSchema.safeParse(setting)
  return parsed.success ? parsed.data : undefined
}

/**
 * The Session's model state as the gateway reads it from the agent's config
 * options: its model select, its thought level, and every other option as a
 * setting. An agent that offers no model select has none to choose.
 */
/** The agent's model select, the first option of the model category. */
export function modelSelectOf(options: readonly SessionConfigOption[]) {
  return options
    .map((option) => categoryOf(option, MODEL_CATEGORY))
    .find(Boolean)
}

export function modelStateOf(
  options: readonly SessionConfigOption[]
): SessionModelsResponse {
  const model = modelSelectOf(options)
  if (!model) throw new AcpRuntimeError("unsupported")
  const effort = options
    .map((option) => categoryOf(option, EFFORT_CATEGORY))
    .find(Boolean)
  const efforts = effort
    ? choicesOf(effort).map(({ value, name }) => ({ id: value, name }))
    : []
  const settings = options
    .filter((option) => option !== model && option !== effort)
    .flatMap((option) => settingOf(option) ?? [])
    .slice(0, MAX_SETTINGS)
  return SessionModelsResponseSchema.parse({
    selectedId: model.currentValue,
    ...(effort ? { effortId: effort.currentValue } : {}),
    // The agent reports the thought levels of the model it runs now alone.
    options: choicesOf(model).map(({ value, name, group }) => ({
      id: value,
      label: name || value,
      group: group ?? model.name,
      ...(value === model.currentValue && efforts.length ? { efforts } : {}),
    })),
    ...(settings.length ? { settings } : {}),
  })
}

/** The config writes one model update makes, in the order it names them. */
export function configWritesOf(
  options: readonly SessionConfigOption[],
  patch: SessionModelUpdateRequest
): ConfigWrite[] {
  const writes: ConfigWrite[] = []
  const select = (category: string, value: string) => {
    const option = options
      .map((each) => categoryOf(each, category))
      .find(Boolean)
    if (!option || !choicesOf(option).some((choice) => choice.value === value))
      throw new AcpRuntimeError("invalid_request")
    writes.push({ configId: option.configId, type: "id", value })
  }
  if (patch.selectedId !== undefined) select(MODEL_CATEGORY, patch.selectedId)
  if (patch.effortId !== undefined) select(EFFORT_CATEGORY, patch.effortId)
  if (patch.setting) {
    const { configId, value } = patch.setting
    const option = options.find((each) => each.configId === configId)
    if (option && isFlag(option) && typeof value === "boolean")
      writes.push({ configId, type: "boolean", value })
    else if (
      option &&
      isSelect(option) &&
      typeof value === "string" &&
      choicesOf(option).some((choice) => choice.value === value)
    )
      writes.push({ configId, type: "id", value })
    else throw new AcpRuntimeError("invalid_request")
  }
  return writes
}
