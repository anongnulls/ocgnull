import { Glob } from "@opencode/util/glob"
import { lstatSync, watch, type FSWatcher, type WatchListener } from "node:fs"
import { lstat, readdir, stat } from "node:fs/promises"
import path from "node:path"
import type { Update } from "./watcher.js"

type Input = {
  directory: string
  names?: ReadonlySet<string>
  ignore: readonly string[]
  publish: (update: Update) => void
  onError: (error: unknown) => void
  signal?: AbortSignal
}

function exhausted(error: unknown) {
  return (
    error instanceof Error &&
    "code" in error &&
    (error.code === "EMFILE" || error.code === "ENFILE" || error.code === "ENOSPC")
  )
}

// A failed inotify_init1 can block Parcel's native subscribe before it returns
// a promise. Node's watch API reports the failure and lets us keep observing.
export async function watchLinux(
  input: Input,
  open: (directory: string, options: { recursive: boolean }, callback: WatchListener<string>) => FSWatcher = watch,
) {
  const { directory, names, publish, onError, signal } = input
  let closed = false
  const patterns = input.ignore.map((pattern) => Glob.matcher(pattern))
  const ignored = (file: string) => {
    if (path.isAbsolute(file) || file.split(path.sep).includes("..")) return true
    if (names) return !names.has(file)
    if (!patterns.length) return false
    let part = file
    while (part !== ".") {
      if (patterns.some((match) => match(part) || match(part + "/"))) return true
      part = path.dirname(part)
    }
    return false
  }
  function subscribe() {
    const subscription = open(directory, { recursive: !names }, (event, file) => {
      if (closed) return
      if (!file) {
        for (const name of names ?? [""]) publish({ path: path.join(directory, name), type: "update" })
        return
      }
      if (ignored(file)) return
      const target = path.join(directory, file)
      try {
        const type =
          names || event === "change" ? "update" : lstatSync(target, { throwIfNoEntry: false }) ? "create" : "delete"
        publish({ path: target, type })
      } catch (error) {
        onError(error)
      }
    })
    subscription.on("error", onError)
    return subscription
  }
  signal?.throwIfAborted()
  try {
    const subscription = subscribe()
    const close = () => {
      closed = true
      subscription.close()
    }
    signal?.addEventListener("abort", close, { once: true })
    return {
      backend: "node",
      unsubscribe: async () => {
        signal?.removeEventListener("abort", close)
        close()
      },
    }
  } catch (error) {
    if (!exhausted(error)) throw error
  }

  // The quota is shared with other processes. Observe metadata only while
  // exhausted, without following symlinks or writing a snapshot to disk.
  if (names) await stat(directory)
  const snapshot = async () => {
    const files = new Map<string, string>()
    async function visit(relative: string) {
      const entries = names ?? (await readdir(path.join(directory, relative)))
      for (const name of entries) {
        signal?.throwIfAborted()
        if (closed) return
        const file = path.join(relative, name)
        if (ignored(file)) continue
        const target = path.join(directory, file)
        const info = await lstat(target).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error
        })
        if (!info) continue
        files.set(target, `${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`)
        if (!names && info.isDirectory()) await visit(file)
      }
    }
    await visit("")
    return files
  }
  let previous = await snapshot()
  signal?.throwIfAborted()
  let restored: ReturnType<typeof subscribe> | undefined
  async function poll() {
    try {
      try {
        restored = subscribe()
      } catch (error) {
        if (!exhausted(error)) onError(error)
      }
      // Take one last snapshot after reopening to cover the handover.
      const next = await snapshot()
      if (closed) return
      for (const [file, value] of next) {
        if (previous.get(file) !== value)
          publish({ path: file, type: names || previous.has(file) ? "update" : "create" })
      }
      for (const file of previous.keys()) {
        if (!next.has(file)) publish({ path: file, type: names ? "update" : "delete" })
      }
      previous = next
    } catch (error) {
      if (!closed) onError(error)
    } finally {
      if (!closed && !restored) timer = setTimeout(poll, 1000)
    }
  }
  let timer = setTimeout(poll, 1000)
  const close = () => {
    closed = true
    clearTimeout(timer)
    restored?.close()
  }
  signal?.addEventListener("abort", close, { once: true })
  return {
    backend: "poll",
    unsubscribe: async () => {
      signal?.removeEventListener("abort", close)
      close()
    },
  }
}
