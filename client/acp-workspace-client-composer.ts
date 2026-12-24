import {
  SessionConfigOption,
  SessionUpdate,
  type SessionConfigSelectGroup,
  type SessionConfigSelectOption,
  type Usage,
} from "@agentclientprotocol/sdk/experimental/v2/unstable"

import {
  SessionSettingSchema,
  type SessionSetting,
  type SlashCommand,
} from "../protocol"
import {
  HgwStateMetaSchema,
  HgwUsageMetaSchema,
  type HgwCost,
} from "../protocol/acp"

import type {
  ComposerModelCurrent,
  ComposerModelFeed,
  ComposerTurnUsage,
} from "./workspace"

import type {
  HgwContext,
  HgwModelChoices,
  HgwWorkspaceCapabilities,
} from "./hgw-client"
import { setupOfUpdate } from "./connection"
import { tolerant } from "./tolerant"
import type { AcpConnection, AcpSessionSetup } from "./types"

/**
 * The composer's provider-authoritative Session projection over ACP config
 * options, usage, and commands. ACP config options describe the Session's
 * current configuration, so reasoning efforts belong to the model the Session
 * runs: the gateway re-sends the config options after every model change, which
 * is the only moment the effort list can change.
 */

/** `SessionConfigOption.category` of the two options the composer drives. */
const MODEL_CATEGORY = "model"
const EFFORT_CATEGORY = "thought_level"

type UsageUpdate = Extract<SessionUpdate, { sessionUpdate: "usage_update" }>

function selectOf(option: SessionConfigOption, category: string) {
  return SessionConfigOption.isSelect(option) && option.category === category
    ? option
    : undefined
}

type SelectConfigOption = NonNullable<ReturnType<typeof selectOf>>

export type AcpModelProjection = {
  models?: HgwModelChoices
  modelConfigId?: string
  effortConfigId?: string
}

/** What the Session's settled turns spent, read from their `idle` updates. */
export type AcpTurnUsage = {
  readonly lastTurn?: ComposerTurnUsage
  readonly cost?: HgwCost
}

type SessionEntry = {
  /** What the Session reports it supports, with its commands folded in. */
  capabilities?: HgwWorkspaceCapabilities
  reported?: HgwWorkspaceCapabilities
  commands?: SlashCommand[]
  projection: AcpModelProjection
  /** The model the projection names, the same reference until it changes. */
  current?: ComposerModelCurrent
  context?: HgwContext
  turns?: AcpTurnUsage
  /** Rises with every config option write, so only the newest one projects. */
  writes: number
}

function firstSelect(
  options: readonly SessionConfigOption[],
  category: string
) {
  for (const option of options) {
    const select = selectOf(option, category)
    if (select) return select
  }
  return undefined
}

/** `options` is either a flat list or groups; groups name their own models. */
function entriesOf(
  option: SelectConfigOption
): readonly (SessionConfigSelectOption | SessionConfigSelectGroup)[] {
  return option.options
}

function modelOptionsOf(
  option: SelectConfigOption
): HgwModelChoices["options"] {
  return entriesOf(option).flatMap((entry) =>
    "groupId" in entry
      ? entry.options.map((item) => ({
          id: item.value,
          label: item.name,
          group: entry.name,
        }))
      : [{ id: entry.value, label: entry.name, group: option.name }]
  )
}

/** Each effort with the name its provider gave it. */
function effortsOf(option: SelectConfigOption) {
  return entriesOf(option).flatMap((entry) =>
    ("groupId" in entry ? entry.options : [entry]).map((item) => ({
      id: item.value,
      name: item.name,
    }))
  )
}

/** One option beyond the model and its effort as the setting it offers. */
function settingOf(option: SessionConfigOption): SessionSetting[] {
  const common = {
    configId: option.configId,
    name: option.name,
    ...(option.description ? { description: option.description } : {}),
    ...(option.category ? { category: option.category } : {}),
  }
  const parsed = SessionSettingSchema.safeParse(
    SessionConfigOption.isSelect(option)
      ? {
          type: "select",
          ...common,
          currentValue: option.currentValue,
          options: entriesOf(option).flatMap((entry) =>
            ("groupId" in entry ? entry.options : [entry]).map((item) => ({
              value: item.value,
              name: item.name,
              ...(item.description ? { description: item.description } : {}),
            }))
          ),
        }
      : SessionConfigOption.isBoolean(option)
        ? { type: "boolean", ...common, currentValue: option.currentValue }
        : undefined
  )
  return parsed.success ? [parsed.data] : []
}

/** Translates ACP config options back into the composer's model projection. */
export function projectModels(
  options: readonly SessionConfigOption[]
): AcpModelProjection {
  const model = firstSelect(options, MODEL_CATEGORY)
  if (!model) return {}
  const effort = firstSelect(options, EFFORT_CATEGORY)
  const efforts = effort ? effortsOf(effort) : []
  // The gateway offers at most 32 settings, after the model and its effort.
  const settings = options
    .filter((option) => option !== model && option !== effort)
    .flatMap(settingOf)
    .slice(0, 32)
  return {
    models: {
      selectedId: model.currentValue,
      ...(effort ? { effortId: effort.currentValue } : {}),
      options: modelOptionsOf(model).map((option) =>
        option.id === model.currentValue && efforts.length
          ? { ...option, efforts }
          : option
      ),
      ...(settings.length ? { settings } : {}),
    },
    modelConfigId: model.configId,
    ...(effort ? { effortConfigId: effort.configId } : {}),
  }
}

/**
 * Translates one `usage_update` into the composer's context projection. ACP's
 * own fields carry the two counts; `_meta.hgw` carries what the provider
 * attributed them to and how it arrived at them, and a meta this build cannot
 * read degrades to the counts alone rather than to nothing.
 */
function projectContext(
  update: UsageUpdate,
  meta: unknown
): HgwContext | undefined {
  if (update.size <= 0) return undefined
  const aos = tolerant(HgwUsageMetaSchema).safeParse(meta)
  return {
    usedTokens: update.used,
    maxTokens: update.size,
    source: aos.success ? aos.data.source : "provider-usage",
    ...(aos.success && aos.data.estimated
      ? { estimated: aos.data.estimated }
      : {}),
    ...(aos.success && aos.data.breakdown
      ? { breakdown: aos.data.breakdown }
      : {}),
  }
}

/** The model a projection names; an equal one keeps the previous reference. */
function currentOf(
  projection: AcpModelProjection,
  previous: ComposerModelCurrent | undefined
): ComposerModelCurrent | undefined {
  const models = projection.models
  if (!models) return undefined
  if (
    previous?.selectedId === models.selectedId &&
    previous.effortId === models.effortId
  )
    return previous
  return {
    selectedId: models.selectedId,
    ...(models.effortId === undefined ? {} : { effortId: models.effortId }),
  }
}

const isCount = (value: unknown): value is number =>
  typeof value === "number" && value >= 0

/** The three counts ACP requires; a usage without them reports nothing. */
const isUsage = (value: unknown): value is Usage =>
  typeof value === "object" &&
  value !== null &&
  "inputTokens" in value &&
  "outputTokens" in value &&
  "totalTokens" in value &&
  isCount(value.inputTokens) &&
  isCount(value.outputTokens) &&
  isCount(value.totalTokens)

function turnUsageOf({
  inputTokens,
  outputTokens,
  totalTokens,
  thoughtTokens,
  cachedReadTokens,
  cachedWriteTokens,
}: Usage): ComposerTurnUsage {
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    ...(isCount(thoughtTokens) ? { thoughtTokens } : {}),
    ...(isCount(cachedReadTokens) ? { cachedReadTokens } : {}),
    ...(isCount(cachedWriteTokens) ? { cachedWriteTokens } : {}),
  }
}

/**
 * Folds one settled turn into the Session's spend: its usage becomes the last
 * turn's, and its cost adds to the total while the currency holds. Amounts in
 * two currencies cannot be summed, so a switch restarts the total there.
 */
export function foldTurnUsage(
  previous: AcpTurnUsage | undefined,
  usage: Usage | undefined,
  cost: HgwCost | undefined
): AcpTurnUsage | undefined {
  if (!usage && !cost) return previous
  const total =
    cost && previous?.cost?.currency === cost.currency
      ? { amount: previous.cost.amount + cost.amount, currency: cost.currency }
      : (cost ?? previous?.cost)
  const lastTurn = usage ? turnUsageOf(usage) : previous?.lastTurn
  return {
    ...(lastTurn ? { lastTurn } : {}),
    ...(total ? { cost: total } : {}),
  }
}

/** Slash commands stay part of the capability projection the composer reads. */
function capabilitiesOf(
  capabilities: HgwWorkspaceCapabilities,
  commands: SlashCommand[] | undefined
): HgwWorkspaceCapabilities {
  if (!commands) return capabilities
  return {
    ...capabilities,
    workspace: {
      ...capabilities.workspace,
      slashCommands: { status: "available", scope: "session", commands },
    },
  }
}

/**
 * Folds what each subscribed Session reports into the composer's projection.
 * A Session's entry starts with the first update it sends and goes when the
 * last hold on it is released; the reads are synchronous, so a surface shows
 * whatever the Session has reported so far.
 */
export function createAcpComposerStore(connection: AcpConnection) {
  const sessions = new Map<string, SessionEntry>()
  /** Told of every change to a Session's capabilities, models, or usage. */
  const listeners = new Map<string, Set<() => void>>()
  /** Told only when the model the Session runs changes. */
  const modelListeners = new Map<string, Set<() => void>>()
  const feeds = new Map<string, ComposerModelFeed>()

  function listen(
    registry: Map<string, Set<() => void>>,
    sessionId: string,
    listener: () => void
  ) {
    const registered = registry.get(sessionId) ?? new Set()
    registered.add(listener)
    registry.set(sessionId, registered)
    return () => {
      registered.delete(listener)
      if (!registered.size) registry.delete(sessionId)
    }
  }

  function notify(registry: Map<string, Set<() => void>>, sessionId: string) {
    for (const listener of registry.get(sessionId) ?? []) listener()
  }

  /** The Session's entry, which the first thing it reports starts. */
  function entryOf(sessionId: string) {
    const known = sessions.get(sessionId) ?? { projection: {}, writes: 0 }
    sessions.set(sessionId, known)
    return known
  }

  /**
   * Every projection change goes through here, so the feed follows each one;
   * whoever changes it tells the Session's listeners.
   */
  function project(
    known: SessionEntry,
    sessionId: string,
    next: AcpModelProjection
  ) {
    known.projection = next
    const current = currentOf(next, known.current)
    if (current === known.current) return
    known.current = current
    notify(modelListeners, sessionId)
  }

  /**
   * Folds what the Session reports of its setup, from an update or a setup
   * answer alike: each list it names replaces the one held, and one it leaves
   * out stays.
   */
  function settle(
    known: SessionEntry,
    sessionId: string,
    { configOptions, availableCommands, capabilities }: AcpSessionSetup
  ) {
    if (configOptions) project(known, sessionId, projectModels(configOptions))
    if (availableCommands)
      known.commands = availableCommands.map(({ name, description }) => ({
        name,
        description,
      }))
    if (capabilities) known.reported = capabilities
    if (known.reported)
      known.capabilities = capabilitiesOf(known.reported, known.commands)
    notify(listeners, sessionId)
  }

  function accept(sessionId: string, update: SessionUpdate, meta: unknown) {
    const known = entryOf(sessionId)
    const setup = setupOfUpdate(update, meta)
    if (setup) {
      settle(known, sessionId, setup)
    } else if (SessionUpdate.isUsageUpdate(update)) {
      const context = projectContext(update, meta)
      if (!context) return
      known.context = context
      notify(listeners, sessionId)
    } else if (SessionUpdate.isStateUpdate(update) && update.state === "idle") {
      const aos = HgwStateMetaSchema.safeParse(meta)
      const turns = foldTurnUsage(
        known.turns,
        isUsage(update.usage) ? update.usage : undefined,
        aos.success ? aos.data.cost : undefined
      )
      if (turns === known.turns) return
      known.turns = turns
      notify(listeners, sessionId)
    }
  }

  /**
   * Folds the Session's updates and setup answers until the returned release.
   * The setup the Session already reported comes with the subscription, so a
   * Session held right after it is created reads its models and commands at
   * once.
   */
  function subscribe(sessionId: string) {
    const leave = connection.subscribe(sessionId, {
      update: (update, meta) => accept(sessionId, update, meta),
      setup: (setup) => settle(entryOf(sessionId), sessionId, setup),
      // A from-start replay restates every settled turn, so the spend it
      // folds starts over rather than counting each turn twice.
      replay: () => {
        const replayed = sessions.get(sessionId)
        if (replayed) delete replayed.turns
      },
    })
    return () => {
      leave()
      sessions.delete(sessionId)
      feeds.delete(sessionId)
    }
  }

  /** One feed per Session, so the composer subscribes to a stable value. */
  function modelFeed(sessionId: string): ComposerModelFeed {
    const known = feeds.get(sessionId)
    if (known) return known
    const feed: ComposerModelFeed = {
      current: () => sessions.get(sessionId)?.current,
      subscribe: (listener) => listen(modelListeners, sessionId, listener),
    }
    feeds.set(sessionId, feed)
    return feed
  }

  /**
   * A write's answer is stale once a newer write to the Session started or the
   * Session was released: projecting it would undo what came after it.
   */
  function stale(sessionId: string, known: SessionEntry, generation: number) {
    return sessions.get(sessionId) !== known || known.writes !== generation
  }

  async function select(
    sessionId: string,
    category: typeof MODEL_CATEGORY | typeof EFFORT_CATEGORY,
    valueId: string
  ) {
    const projection = sessions.get(sessionId)?.projection
    const configId =
      (category === MODEL_CATEGORY
        ? projection?.modelConfigId
        : projection?.effortConfigId) ?? category
    return write(sessionId, configId, valueId)
  }

  /** Writes one config option; the answer settles what the Session runs. */
  async function write(
    sessionId: string,
    configId: string,
    value: string | boolean
  ) {
    const known = sessions.get(sessionId)
    if (!known?.projection.models)
      throw new Error("The Session reports no models")
    const generation = ++known.writes
    const next = projectModels(
      await connection.setConfigOption(sessionId, configId, value)
    )
    if (!stale(sessionId, known, generation)) {
      project(known, sessionId, next)
      notify(listeners, sessionId)
    }
    if (!next.models) throw new Error("The Session reports no models")
    return next.models
  }

  return {
    subscribe,
    capabilities: (sessionId: string) => sessions.get(sessionId)?.capabilities,
    models: (sessionId: string) => sessions.get(sessionId)?.projection.models,
    /** The newest reading, or none while the provider has reported none. */
    context: (sessionId: string) => sessions.get(sessionId)?.context,
    /** The settled turns' spend. */
    turnUsage: (sessionId: string) => sessions.get(sessionId)?.turns,
    listen: (sessionId: string, listener: () => void) =>
      listen(listeners, sessionId, listener),
    modelFeed,
    selectModel: (sessionId: string, selectedId: string) =>
      select(sessionId, MODEL_CATEGORY, selectedId),
    selectEffort: (sessionId: string, effortId: string) =>
      select(sessionId, EFFORT_CATEGORY, effortId),
    /** Sets one of the Session's `settings` by its `configId`. */
    selectSetting: (
      sessionId: string,
      configId: string,
      value: string | boolean
    ) => write(sessionId, configId, value),
  }
}
