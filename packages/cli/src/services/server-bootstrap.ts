import { Effect } from "effect"
import { createReadStream, fstatSync } from "node:fs"

// The parent writes a single 64-byte credential as hex and a newline. With fd 0,
// the same pipe stays open as the child's ownership lease after this first frame.
export function readBootstrap(fd: number) {
  return Effect.callback<string, Error>((resume) => {
    const failed = Effect.fail(new Error("Missing or invalid server bootstrap frame"))
    const input = (() => {
      if (!Number.isSafeInteger(fd) || fd < 0 || fd === 1 || fd === 2) return
      try {
        const stat = fstatSync(fd)
        if (!stat.isFIFO() && !stat.isSocket()) return
        return fd === 0 ? process.stdin : createReadStream("", { fd })
      } catch {
        return
      }
    })()
    if (!input) return resume(failed)
    const frame = Buffer.alloc(129)
    let offset = 0
    const cleanup = () => {
      input.off("error", fail)
      input.off("close", fail)
      input.off("end", fail)
      input.off("data", data)
      frame.fill(0)
      if (fd === 0) input.pause()
      else input.destroy()
    }
    const fail = () => {
      cleanup()
      resume(failed)
    }
    const data = (chunk: Buffer) => {
      if (chunk.length > frame.length - offset) return fail()
      offset += chunk.copy(frame, offset)
      if (offset !== frame.length) return
      const password = frame.toString("latin1", 0, 128)
      if (frame[128] !== 10 || !/^[0-9a-f]{128}$/i.test(password)) return fail()
      cleanup()
      resume(Effect.succeed(password))
    }
    input.once("error", fail)
    input.once("close", fail)
    input.once("end", fail)
    input.on("data", data)
    input.resume()
    if (input.readableEnded || input.destroyed) fail()
    return Effect.sync(cleanup)
  }).pipe(Effect.timeout("15 seconds"))
}
