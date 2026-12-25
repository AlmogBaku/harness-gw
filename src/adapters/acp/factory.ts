import { defaultClock } from "../../../lifecycle"
import type { RuntimeConfig, RuntimeLimits } from "../../config"
import { withHistoryImageArtifacts } from "../../core/history-image-artifacts"
import type { RuntimeInstance } from "../../core/runtime"
import { withMcpApps } from "../../mcp-apps/annotate"
import { readSecretFile } from "../../secrets"
import { coordinatedRuntime } from "../create-coordinator"
import type { RuntimeServices } from "../create-runtime"
import { AcpRuntime } from "./adapter"
import {
  createKubernetesChats,
  createKubernetesDirectory,
  createKubernetesMaker,
  createKubernetesMarks,
  createKubernetesSchedules,
} from "./kubernetes"
import { createSandboxdDialer, createSandboxdFiles } from "./sandboxd"
import {
  coordinatorOpener,
  ScheduleRunner,
  type SessionOpener,
} from "./schedules"

export type AcpRuntimeConfig = Extract<RuntimeConfig, { kind: "acp" }>

/**
 * The `acp` runtime on Kubernetes: the labelled Sandboxes of one namespace
 * are its Agents, and sandboxd in each starts its agent program. Sessions
 * that the open-Session tool and the schedules open run through the
 * instance's coordinator, as an operator's would.
 */
export async function createAcpRuntime(
  config: AcpRuntimeConfig,
  limits: RuntimeLimits,
  { logger, credentials }: RuntimeServices
): Promise<RuntimeInstance> {
  const readToken = credentials.register(readSecretFile, (value) => [value])
  // Read on every dial, so a rotated token applies without a restart; read
  // once here so a missing file still fails the start.
  const token = () => readToken(config.sandboxd.tokenFile)
  await token()
  const directory = createKubernetesDirectory({ namespace: config.namespace })
  let opener: SessionOpener = () =>
    Promise.reject(new Error("The runtime is not started yet"))
  const open: SessionOpener = (agentId, opening) => opener(agentId, opening)
  const runtime = new AcpRuntime({
    directory,
    dialer: createSandboxdDialer({
      port: config.sandboxd.port,
      token,
      command: config.command,
      cwd: config.folder,
    }),
    files: createSandboxdFiles({ port: config.sandboxd.filesPort, token }),
    folder: config.folder,
    logger,
    clock: defaultClock,
    schedules: createKubernetesSchedules({ namespace: config.namespace }),
    chats: createKubernetesChats({ namespace: config.namespace }),
    marks: createKubernetesMarks({ namespace: config.namespace }),
    open,
    ...(config.template
      ? {
          creation: {
            maker: createKubernetesMaker({
              namespace: config.namespace,
              template: config.template,
            }),
          },
        }
      : {}),
  })
  const runner = new ScheduleRunner({
    directory,
    open,
    clock: defaultClock,
    logger,
  })
  const instance = coordinatedRuntime(
    config.id,
    {
      runtime: withMcpApps(withHistoryImageArtifacts(runtime)),
      close: () => {
        runner.close()
        return runtime.close()
      },
    },
    limits,
    logger
  )
  opener = coordinatorOpener(instance)
  runner.start()
  return instance
}
