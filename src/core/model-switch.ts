import type { SessionModelsResponse } from "../../protocol"

/**
 * A model the provider reported the Session moved to mid-turn: its catalog
 * id, and its name and group when the adapter could name it.
 */
export type ModelSwitch = {
  readonly id: string
  readonly label?: string | undefined
  readonly group?: string | undefined
}

/**
 * The catalog with `change`'s model selected. A switch may name a model the
 * catalog does not list yet; named, it leads the options as the adapter
 * named it, so no reader shows its opaque id. Unnamed, the catalog stays as
 * it is, and the reader offers the id alone. No change, no change.
 */
export function switchedModels(
  models: SessionModelsResponse,
  change: ModelSwitch | undefined
): SessionModelsResponse {
  if (!change) return models
  const { id, label, group } = change
  const listed = models.options.some((option) => option.id === id)
  return {
    ...models,
    selectedId: id,
    ...(listed || label === undefined || group === undefined
      ? {}
      : { options: [{ id, label, group }, ...models.options] }),
  }
}
