import { defaultClock } from "../../../lifecycle"
import type { RuntimeConfig, RuntimeLimits } from "../../config"
import type { RuntimeInstance } from "../../core/runtime"
import { readSecretFile } from "../../secrets"
import { coordinatedRuntime } from "../create-coordinator"
import type { RuntimeServices } from "../create-runtime"
import { AcpRuntime } from "./adapter"
import { createKubernetesDirectory, createKubernetesMaker } from "./kubernetes"
import { createSandboxdDialer, createSandboxdFiles } from "./sandboxd"

export type AcpRuntimeConfig = Extract<RuntimeConfig, { kind: "acp" }>

/**
 * The `acp` runtime on Kubernetes: the labelled Sandboxes of one namespace
 * are its Agents, and sandboxd in each starts its agent program.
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
  const runtime = new AcpRuntime({
    directory: createKubernetesDirectory({ namespace: config.namespace }),
    dialer: createSandboxdDialer({
      port: config.sandboxd.port,
      token,
      command: config.command,
      cwd: config.folder,
    }),
    folder: config.folder,
    logger,
    clock: defaultClock,
    ...(config.template
      ? {
          creation: {
            maker: createKubernetesMaker({
              namespace: config.namespace,
              template: config.template,
            }),
            files: createSandboxdFiles({
              port: config.sandboxd.filesPort,
              token,
            }),
          },
        }
      : {}),
  })
  return coordinatedRuntime(
    config.id,
    { runtime, close: () => runtime.close() },
    limits,
    logger
  )
}
