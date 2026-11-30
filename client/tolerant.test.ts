import { describe, expect, it } from "vitest"
import { z } from "zod"

import { tolerant } from "./tolerant"

/** Two strict branches that both read `{ a }`, so a key neither knows fails both. */
const Overlapping = z.object({
  outer: z.union([
    z.strictObject({ a: z.string() }),
    z.strictObject({ a: z.string(), b: z.string().optional() }),
  ]),
})
const Variants = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("on"), at: z.number() }),
  z.strictObject({ status: z.literal("off") }),
])

describe("tolerant parse", () => {
  it.each<[string, z.ZodType, unknown, unknown]>([
    [
      "a key no branch of a union knows, by the first branch it fits",
      Overlapping,
      { outer: { a: "1", later: 2 } },
      { outer: { a: "1" } },
    ],
    [
      "a variant a discriminated union does not name",
      Variants,
      { status: "paused", later: 2 },
      undefined,
    ],
    [
      "a union branch whose known key is of the wrong type",
      Variants,
      { status: "on", at: "noon", later: 2 },
      undefined,
    ],
  ])("reads %s", (_case, schema, value, read) => {
    const result = tolerant(schema).safeParse(value)

    expect(result.success ? result.data : undefined).toEqual(read)
  })
})
