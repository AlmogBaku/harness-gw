import { readSessionMessageIdentity } from "@openclaw/gateway-client"

import { storedPrompt } from "./prompt-queue"

/**
 * Names one run's replies, live and in history alike. OpenClaw gives a reply
 * it streams no id its transcript keeps, but names the run on both, so a reply
 * is its run and its place among the run's replies. Only text opens one: a
 * thought or a call that one side does not show never moves the count.
 */
export class OpenClawReplyNames {
  readonly #run: string
  #base: string
  #count = 0
  /** Whether more text still belongs to the reply that opened last. */
  #open = false

  constructor(runId: string) {
    this.#run = `${runId}:assistant`
    this.#base = this.#run
  }

  /** The reply text arriving now belongs to. */
  text() {
    if (!this.#open) this.#count += 1
    this.#open = true
    return this.#name(this.#count)
  }

  /** The reply a thought arriving now leads to. */
  thought() {
    return `${this.#name(this.#open ? this.#count : this.#count + 1)}:thought`
  }

  /** The reply a call arriving now belongs to, which it ends. */
  call() {
    this.#open = false
    return this.#name(Math.max(this.#count, 1))
  }

  /** The reply that opened last is over. */
  end() {
    this.#open = false
  }

  /**
   * Moves to the last reply `stored` named, where this one missed some; text
   * from here on belongs to it. Answers whether it moved.
   */
  catchUp(stored: OpenClawReplyNames) {
    if (stored.#base !== this.#base || stored.#count <= this.#count)
      return false
    this.#count = stored.#count
    this.#open = true
    return true
  }

  get open() {
    return this.#open
  }

  /**
   * The run took in the prompt `messageId`. A history page can begin at it, so
   * the replies after it are counted from it.
   */
  prompt(messageId: string) {
    this.#base = `${this.#run}:after:${messageId}`
    this.#count = 0
    this.#open = false
  }

  #name(place: number) {
    return place === 1 ? this.#base : `${this.#base}:${place}`
  }
}

/** The run that wrote an assistant row, unless the row was imported. */
function writerRunId(row: unknown) {
  const identity = readSessionMessageIdentity(row)
  return identity?.role === "assistant" && !identity.isImported
    ? identity.runId
    : undefined
}

function blocks(row: unknown): { type?: unknown; text?: unknown }[] {
  const { content } = row as { content?: unknown }
  if (typeof content === "string") return [{ type: "text", text: content }]
  return Array.isArray(content)
    ? content.filter((part) => typeof part === "object" && part !== null)
    : []
}

/**
 * Walks stored rows in order and names each assistant row that names its run.
 * `names` continues a run's count past the rows.
 */
export function storedReplies(rows: readonly unknown[]) {
  const names = new Map<string, OpenClawReplyNames>()
  const of = (runId: string) => {
    const known = names.get(runId) ?? new OpenClawReplyNames(runId)
    names.set(runId, known)
    return known
  }
  const ids = rows.map((row) => {
    const steered = storedPrompt(row)
    if (typeof steered?.steered === "string")
      of(steered.steered).prompt(steered.messageId)
    const runId = writerRunId(row)
    if (!runId) return undefined
    const run = of(runId)
    run.end()
    const parts = blocks(row)
    const said = parts.some(
      ({ type, text }) => type === "text" && typeof text === "string" && text
    )
    const id = said ? run.text() : run.call()
    if (parts.some(({ type }) => type === "toolCall")) run.call()
    return id
  })
  return { ids, names: of }
}
