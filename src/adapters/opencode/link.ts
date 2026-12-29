import type { Clock, Logger } from "../../../lifecycle"
import {
  createLink,
  type Link,
  type LinkOptions,
  type LinkState,
  type ServerLink,
} from "../../core/link"
import { OpenCodeClientError } from "./client"
import { openCodeFailure } from "./failures"

type WatchOptions = Pick<LinkOptions, "dial" | "onError" | "bindings">

/**
 * Hands each value of a watch's stream to `read` until the returned release.
 * A stream that ends or fails, or a value `read` throws at, is told to `lost`.
 */
export function followStream<T>(
  source: AsyncIterable<T> & { abort(): void },
  read: (value: T) => void | Promise<void>,
  lost: (cause: unknown) => void
) {
  let released = false
  ;(async () => {
    for await (const value of source) {
      if (released) return
      await read(value)
    }
    // A lost read stream: nothing it asked of OpenCode happened.
    throw new OpenCodeClientError("unavailable")
  })().catch((cause: unknown) => {
    if (!released) lost(cause)
  })
  return () => {
    released = true
    source.abort()
  }
}

/**
 * OpenCode's link, as its Sessions' event-stream watches meet it. Each watch
 * is one core link: redialed on backoff behind a breaker, and stopped once its
 * Session is gone or OpenCode refuses the password. A refused watch rides on
 * the credential, which is down while OpenCode refuses the password as it
 * reads now, so the watch redials once the password changes. The link is lost
 * while any watch is down, from its first failure until it is up again; a
 * gone Session says nothing of OpenCode, so its watch does not count.
 */
export class OpenCodeLink implements ServerLink {
  /** Each watch that is down, and whether OpenCode refused it the password. */
  readonly #down = new Map<object, boolean>()
  readonly #stops = new Set<() => void>()
  readonly #listeners = new Set<(state: LinkState) => void>()
  readonly #credential: Link
  /**
   * Takes the credential down, from its latest dial on. It is never cleared:
   * the link ignores it once it has left that dial, and the next dial
   * replaces it.
   */
  #refuse: ((cause: unknown) => void) | undefined
  #closed = false

  constructor(
    private readonly options: Readonly<{
      logger: Logger
      clock: Clock
      credentialRefused: () => Promise<boolean>
    }>
  ) {
    this.#credential = createLink({
      dial: async (_signal, lost) => {
        // Before the check, so a refusal heard during it is not missed.
        this.#refuse = lost
        if (await options.credentialRefused())
          throw new OpenCodeClientError("authentication")
      },
      // A refused password is waited out on backoff, never an end.
      publicError: () => undefined,
      logger: options.logger,
      clock: options.clock,
      bindings: { link: "credential" },
    })
  }

  state(): LinkState {
    return this.#down.size > 0 ? "lost" : "ready"
  }

  /** Why the link is lost, where a watch says: OpenCode refused the password. */
  failure() {
    return [...this.#down.values()].includes(true)
      ? ("runtime_authentication_required" as const)
      : undefined
  }

  subscribe(listener: (state: LinkState) => void) {
    this.#listeners.add(listener)
    return () => {
      this.#listeners.delete(listener)
    }
  }

  /** Keeps one watch up until the returned stop, which may run more than once. */
  watch({ dial, onError, bindings }: WatchOptions) {
    if (this.#closed) return () => {}
    const watch = {}
    const link = createLink({
      dial: async (signal, lost) => {
        try {
          return await dial(signal, (cause) => {
            this.#heard(cause)
            lost(cause)
          })
        } catch (error) {
          this.#heard(error)
          throw error
        }
      },
      publicError: openCodeFailure,
      onError: (cause) => {
        const kind = openCodeFailure(cause)?.kind
        this.#mark(
          watch,
          kind !== "gone",
          kind === "runtime_authentication_required"
        )
        onError?.(cause)
      },
      upstream: this.#credential,
      logger: this.options.logger,
      clock: this.options.clock,
      bindings,
    })
    link.subscribe((state) => {
      if (state === "ready") this.#mark(watch, false)
    })
    const stop = () => {
      if (!this.#stops.delete(stop)) return
      link.dispose()
      this.#mark(watch, false)
    }
    this.#stops.add(stop)
    return stop
  }

  /** Stops every watch, so none of them dials again. */
  close() {
    this.#closed = true
    for (const stop of [...this.#stops]) stop()
    this.#credential.dispose()
  }

  /** Takes the credential down on each failure that says OpenCode refused it. */
  #heard(cause: unknown) {
    if (openCodeFailure(cause)?.kind === "runtime_authentication_required")
      this.#refuse?.(cause)
  }

  #mark(watch: object, down: boolean, refused = false) {
    const before = this.state()
    if (down) this.#down.set(watch, refused)
    else this.#down.delete(watch)
    const after = this.state()
    if (after === before) return
    for (const listener of [...this.#listeners]) listener(after)
  }
}
