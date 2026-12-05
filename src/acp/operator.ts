import type { Logger } from "../../lifecycle"
import { HGW_ACP_PATH } from "../../protocol/acp"
import type { Catalog } from "../core/catalog"
import { OPERATOR_PRINCIPAL } from "../core/principal"
import type { RuntimeInstance, ServerAttachmentStages } from "../core/runtime"
import type { PresenceRegistry } from "../push/presence"
import { createActivityFeed } from "./activity-feed"
import { createHgwAcpAgent } from "./agent"
import { createReadState } from "./read-state"
import { createAcpService } from "./service"
import type { Channels } from "../core/channel"
import * as translators from "./translate"
import type { AcpListenerContext } from "./types"

export type OperatorAcpServiceOptions = {
  runtimeInstance: RuntimeInstance
  /** Shared with the HTTP app so prompts can reference REST-staged batches. */
  attachmentStages: ServerAttachmentStages
  /** The channels the guest listener shares, so both see one per Session. */
  channels: Channels
  /** Where this listener's connections write their structured lines. */
  logger: Logger
  /** Shared with push delivery; absent means nothing observes presence. */
  presence?: PresenceRegistry
  /** The workspace catalog the guest listener shares, with its row cache. */
  catalog: Catalog
  /**
   * Which principal an upgrade belongs to: the operator the tailnet endpoint
   * identified, else the shared operator, as it is by default.
   */
  principalOf?: (request: Request) => string
  now?: () => number
}

/**
 * The operator listener's ACP service: the deployment's one catalog and
 * activity feed, which each connection opens once initialized, and per
 * accepted connection its own read-state service.
 */
export function createOperatorAcpService({
  runtimeInstance,
  attachmentStages,
  channels,
  logger,
  presence,
  catalog,
  principalOf = () => OPERATOR_PRINCIPAL,
  now = Date.now,
}: OperatorAcpServiceOptions) {
  const role = "operator" as const
  const activityFeed = createActivityFeed({
    catalog,
    coordinator: runtimeInstance.sessions,
    now,
  })
  const service = createAcpService({
    role,
    principalOf,
    agent: createHgwAcpAgent,
    agentAddress: {
      path: HGW_ACP_PATH,
      exists: async (agentId) =>
        (await catalog.agents()).agents.some(
          ({ summary }) => summary.id === agentId
        ),
      publicError: (cause) => runtimeInstance.runtime.publicError(cause),
    },
    logger,
    connection: (connectionId, principalId, agentId): AcpListenerContext => ({
      connectionId,
      principalId,
      ...(agentId === undefined ? {} : { agentId }),
      role,
      publicError: (cause) => runtimeInstance.runtime.publicError(cause),
      steerAck: runtimeInstance.runtime.translation?.steerAck,
      catalog,
      translators,
      attachmentStages,
      channels,
      logger: logger.child({ connectionId, role }),
      presence,
      readState: createReadState({
        catalog,
        relighting: runtimeInstance.runtime.translation?.relighting,
        now,
        // The agent already projects every changed row to its connection.
        onUnreadChanged: () => undefined,
      }),
      activityFeed,
    }),
  })
  // The cache is part of the listener's surface: push delivery gates on the
  // rows this listener keeps current, and there is only ever one of them. The
  // channels are exposed alike, so the composition can show both listeners
  // share them.
  return { ...service, sessionRows: catalog.rows, channels }
}
