import { CString, dlopen, FFIType, ptr, suffix, type Pointer } from "bun:ffi"
import { existsSync } from "node:fs"
import { dirname, join } from "node:path"

/** The address and credential of a started node's LocalAPI on loopback. */
export type TailscaleLoopback = { address: string; localApiCredential: string }

/**
 * The calls the gateway makes into libtailscale, one node per handle. Each
 * throws with the library's own message when the call fails. The node module
 * takes this seam, so only this file loads the native library.
 */
export interface TailscaleLibrary {
  create(): number
  setDir(node: number, dir: string): void
  setHostname(node: number, hostname: string): void
  setAuthKey(node: number, authKey: string): void
  start(node: number): void
  /** The node's status, the JSON LocalAPI's `/status` answers, parsed. */
  status(node: number): unknown
  loopback(node: number): TailscaleLoopback
  close(node: number): void
}

/** A credential is 32 bytes and its NUL terminator (`tailscale.h`). */
const CREDENTIAL_BYTES = 33
const ADDRESS_BYTES = 256
const ERROR_BYTES = 1024

const cString = (value: string) => Buffer.from(`${value}\0`)
const fromBuffer = (buffer: Buffer) =>
  buffer.toString("utf8", 0, Math.max(0, buffer.indexOf(0)))

/** glibc's `struct sigaction` on x86-64 and arm64: handler, mask, flags. */
const SIGACTION_BYTES = 152
const SIGACTION_FLAGS_OFFSET = 136
/** Linux's signals, 1 to 64. */
const SIGNALS = 64

/**
 * Loads the library and then gives back every signal handler it did not take
 * over the flags it had. The Go runtime's library start adds `SA_ONSTACK` to
 * every handler already installed (runtime/signal_unix.go, `initsig`), which
 * includes the one JavaScriptCore suspends a thread with for its garbage
 * collector. Bun's threads keep an alternate signal stack of their own, so that
 * handler then runs on it, sees a stack pointer outside the thread's stack and
 * backs off, and the collector retries for ever (WTF ThreadingPOSIX.cpp,
 * `signalHandlerSuspendResume`): the whole process stops seconds later. Only a
 * signal Go installed its own handler for keeps Go's change.
 */
function keepingSignalFlags<T>(load: () => T): T {
  if (process.platform !== "linux") return load()
  const libcLibrary = dlopen("libc.so.6", {
    sigaction: {
      args: [FFIType.i32, FFIType.ptr, FFIType.ptr],
      returns: FFIType.i32,
    },
  })
  const libc = libcLibrary.symbols
  const read = (signal: number) => {
    const action = Buffer.alloc(SIGACTION_BYTES)
    return libc.sigaction(signal, null, ptr(action)) === 0 ? action : undefined
  }
  const before = Array.from({ length: SIGNALS }, (_, index) => read(index + 1))
  const loaded = load()
  before.forEach((action, index) => {
    const now = action && read(index + 1)
    if (!action || !now) return
    const sameHandler = action.readBigUInt64LE(0) === now.readBigUInt64LE(0)
    const flagsChanged =
      action.readInt32LE(SIGACTION_FLAGS_OFFSET) !==
      now.readInt32LE(SIGACTION_FLAGS_OFFSET)
    if (sameHandler && flagsChanged)
      libc.sigaction(index + 1, ptr(action), null)
  })
  libcLibrary.close()
  return loaded
}

/**
 * The library beside the gateway's executable, where a release archive puts
 * it, or else its name, which the default library path resolves: the image
 * installs it there, and elsewhere the library path names its folder.
 */
function libraryName(): string {
  const name = `libtailscale.${suffix}`
  const beside = join(dirname(process.execPath), name)
  return existsSync(beside) ? beside : name
}

/** Opens libtailscale, from beside the executable or the library path. */
export function openTailscaleLibrary(name = libraryName()): TailscaleLibrary {
  const { symbols } = keepingSignalFlags(() =>
    dlopen(name, {
      tailscale_new: { args: [], returns: FFIType.i32 },
      tailscale_set_dir: {
        args: [FFIType.i32, FFIType.cstring],
        returns: FFIType.i32,
      },
      tailscale_set_hostname: {
        args: [FFIType.i32, FFIType.cstring],
        returns: FFIType.i32,
      },
      tailscale_set_authkey: {
        args: [FFIType.i32, FFIType.cstring],
        returns: FFIType.i32,
      },
      tailscale_start: { args: [FFIType.i32], returns: FFIType.i32 },
      tailscale_close: { args: [FFIType.i32], returns: FFIType.i32 },
      tailscale_loopback: {
        args: [FFIType.i32, FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.ptr],
        returns: FFIType.i32,
      },
      tailscale_status_json: {
        args: [FFIType.i32, FFIType.ptr],
        returns: FFIType.i32,
      },
      tailscale_errmsg: {
        args: [FFIType.i32, FFIType.ptr, FFIType.u64],
        returns: FFIType.i32,
      },
      // The C library's own, which the Go runtime links: the status string is
      // malloc'd and the caller frees it.
      free: { args: [FFIType.ptr], returns: FFIType.void },
    })
  )

  const check = (node: number, code: number, call: string) => {
    if (code === 0) return
    const message = Buffer.alloc(ERROR_BYTES)
    symbols.tailscale_errmsg(node, ptr(message), message.length)
    throw new Error(`tailscale ${call} failed: ${fromBuffer(message)}`)
  }

  return {
    create: () => symbols.tailscale_new(),
    setDir: (node, dir) =>
      check(node, symbols.tailscale_set_dir(node, cString(dir)), "set_dir"),
    setHostname: (node, hostname) =>
      check(
        node,
        symbols.tailscale_set_hostname(node, cString(hostname)),
        "set_hostname"
      ),
    setAuthKey: (node, authKey) =>
      check(
        node,
        symbols.tailscale_set_authkey(node, cString(authKey)),
        "set_authkey"
      ),
    start: (node) => check(node, symbols.tailscale_start(node), "start"),
    status(node) {
      const out = new BigUint64Array(1)
      check(node, symbols.tailscale_status_json(node, ptr(out)), "status")
      const address = Number(out[0]) as Pointer
      try {
        return JSON.parse(new CString(address).toString()) as unknown
      } finally {
        symbols.free(address)
      }
    },
    loopback(node) {
      const address = Buffer.alloc(ADDRESS_BYTES)
      const proxyCredential = Buffer.alloc(CREDENTIAL_BYTES)
      const localApiCredential = Buffer.alloc(CREDENTIAL_BYTES)
      check(
        node,
        symbols.tailscale_loopback(
          node,
          ptr(address),
          address.length,
          ptr(proxyCredential),
          ptr(localApiCredential)
        ),
        "loopback"
      )
      return {
        address: fromBuffer(address),
        localApiCredential: fromBuffer(localApiCredential),
      }
    },
    close: (node) => check(node, symbols.tailscale_close(node), "close"),
  }
}
