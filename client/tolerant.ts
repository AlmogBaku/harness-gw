import type { z } from "zod"

/** What a parse boundary needs of a schema. */
type Schema<T> = Pick<z.ZodType<T>, "safeParse">

type Issue = z.core.$ZodIssue

/** The most passes a value takes to shed keys nested ever deeper. */
const MAX_PASSES = 8

/**
 * Every key `issues` report unknown, by its whole path, when that is all that
 * is wrong; otherwise undefined. A union none of whose branches matched
 * reports each branch's issues relative to itself: the first branch that
 * failed on unknown keys alone is the one they are shed for.
 */
function unknownKeys(
  issues: readonly Issue[],
  prefix: readonly PropertyKey[] = []
): PropertyKey[][] | undefined {
  const found: PropertyKey[][] = []
  for (const issue of issues) {
    const path = [...prefix, ...issue.path]
    if (issue.code === "unrecognized_keys")
      found.push(...issue.keys.map((key) => [...path, key]))
    else if (issue.code === "invalid_union") {
      const branch = issue.errors
        .map((branchIssues) => unknownKeys(branchIssues, path))
        .find((keys) => keys !== undefined && keys.length > 0)
      if (branch === undefined) return undefined
      found.push(...branch)
    } else return undefined
  }
  return found
}

/** `value` without the key at `path`, copying only what lies along it. */
function withoutKey(value: unknown, path: readonly PropertyKey[]): unknown {
  const [head, ...rest] = path
  if (head === undefined || typeof value !== "object" || value === null)
    return value
  const copy = (Array.isArray(value) ? [...value] : { ...value }) as Record<
    PropertyKey,
    unknown
  >
  if (rest.length === 0) delete copy[head]
  else copy[head] = withoutKey(copy[head], rest)
  return copy
}

/**
 * `schema` as a client reads what the gateway sends: a key it does not know is
 * dropped wherever a strict object sits, so a later gateway may add one, and
 * every key it knows is still validated. A value that fails for any other
 * reason, a known key of the wrong type, an unknown enum value or union
 * variant, still fails. What a client sends stays strict.
 */
export function tolerant<T>(schema: Schema<T>) {
  const safeParse = (value: unknown): z.ZodSafeParseResult<T> => {
    let result = schema.safeParse(value)
    for (let pass = 0; !result.success && pass < MAX_PASSES; pass += 1) {
      const unknown = unknownKeys(result.error.issues)
      if (!unknown?.length) break
      value = unknown.reduce(withoutKey, value)
      result = schema.safeParse(value)
    }
    return result
  }
  return {
    safeParse,
    parse(value: unknown): T {
      const result = safeParse(value)
      if (result.success) return result.data
      throw result.error
    },
  }
}
