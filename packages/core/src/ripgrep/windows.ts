import path from "node:path"
import { Effect, Stream } from "effect"
import { Entry, Match } from "@opencode/schema/filesystem"
import { waitForAbort } from "@opencode/util/process"
import type { FileAccess } from "../file-access.js"
import type { Environment } from "../environment/index.js"
import { bindLocalPath, localBinding } from "../environment/local.js"
import { openTargetDirectory } from "../environment/secure-path.js"
import { RelativePath } from "../schema.js"
import type { GlobInput, GrepInput } from "../ripgrep.js"

type Bound = { name: string; files: Environment.Files }
const changed = () => Effect.fail(new Error("Missing or changed search target"))

type Ignore = { prefix: string; directory: boolean; negate: boolean; glob: Bun.Glob; anchored: boolean }

// Explicit file globs override file exclusions, but they do not reopen
// pruned directories. Never consult a global or parent ignore file.
function rules(folder: string, text: string) {
  const result: Ignore[] = []
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trimEnd()
    if (!line || line.startsWith("#")) continue
    const negate = line.startsWith("!")
    const directory = line.endsWith("/")
    const pattern = line.slice(negate ? 1 : 0, directory ? -1 : undefined)
    if (!pattern) continue
    result.push({
      prefix: folder ? folder + "/" : "",
      directory,
      negate,
      anchored: pattern.includes("/"),
      glob: new Bun.Glob(pattern.startsWith("/") ? pattern.slice(1) : pattern),
    })
  }
  return result
}

// Pin the directory throughout traversal. Every child must be its own
// canonical entry below the approved directory, even if replaced between
// listing and binding. A junction or a symlink is never traversed.
const walk = Effect.fnUntraced(function* (
  input: GlobInput | GrepInput,
  target: FileAccess.Target,
  pattern: string | undefined,
  hidden: boolean,
  visit: (relative: string, bound: Bound) => Effect.Effect<boolean, unknown>,
) {
  const { files } = target.environment
  const root = localBinding(files)
  if (input.environment !== target.environment || !target.environment.local || root?.requested !== target.absolute)
    return yield* changed()
  if ("file" in input && input.file !== undefined) {
    if (!root.file?.isFile() || root.file.nlink !== 1n || path.basename(target.absolute) !== input.file)
      return yield* changed()
    yield* visit(input.file, { name: target.absolute, files })
    return
  }
  if (!root.file?.isDirectory() || !input.readable) return yield* changed()
  yield* Effect.acquireRelease(
    Effect.tryPromise(() => openTargetDirectory(root)),
    (dir) => Effect.promise(() => dir.close()),
  )
  const glob = pattern ? yield* Effect.try(() => new Bun.Glob(pattern)) : undefined
  const childBinding = Effect.fnUntraced(function* (child: string) {
    const absolute = path.join(root.canonical, child)
    const binding = yield* bindLocalPath(files, absolute).pipe(Effect.orElseSucceed(() => undefined))
    if (binding?.canonical !== absolute) return
    const entry = localBinding(binding.files)
    if (!entry || entry.link || !entry.file) return
    return { name: absolute, files: binding.files, info: entry.file }
  })
  const stack: { relative: string; bound: Bound; ignores: Ignore[] }[] = [
    { relative: "", bound: { name: target.absolute, files }, ignores: [] },
  ]
  while (stack.length) {
    const { relative, bound, ignores: inherited } = stack.pop()!
    const entries = yield* bound.files.list(bound.name)
    const ignores = inherited.slice()
    for (const name of [".gitignore", ".ignore", ".rgignore"]) {
      if (!entries.some((entry) => entry.type === "file" && entry.name === name)) continue
      const child = relative ? relative + "/" + name : name
      if (!(yield* input.readable(child))) continue
      const config = yield* childBinding(child)
      if (!config?.info.isFile() || config.info.nlink !== 1n) continue
      const { bytes } = yield* config.files.read(config.name, { offset: 0, length: 1024 * 1024 })
      const more = yield* Effect.try(() => rules(relative, Buffer.from(bytes).toString("utf8")))
      for (const rule of more) ignores.push(rule)
    }
    for (const { name, type } of entries) {
      if (type !== "file" && type !== "directory") continue
      if (name.toLowerCase() === ".git" || (!hidden && name.startsWith("."))) continue
      if (!name || name === "." || name === ".." || /[\\/:\0]/.test(name)) continue
      const child = relative ? relative + "/" + name : name
      const ignored = ignores.findLast(
        (rule) =>
          (!rule.directory || type === "directory") &&
          rule.glob.match(rule.anchored ? child.slice(rule.prefix.length) : name),
      )
      if (ignored && !ignored.negate && (type === "directory" || !glob || pattern?.startsWith("!"))) continue
      if (type === "file") {
        if (glob && !glob.match(pattern?.includes("/") ? child : name)) continue
        if (!(yield* input.readable(child))) continue
      }
      const next = yield* childBinding(child)
      if (!next) continue
      if (type === "directory" && next.info.isDirectory()) stack.push({ relative: child, bound: next, ignores })
      if (type === "file" && next.info.isFile() && next.info.nlink === 1n && (yield* visit(child, next))) return
    }
  }
})

const entry = (relative: string) => Entry.make({ path: RelativePath.make(relative), type: "file" })
const abortable = <A, E>(program: Effect.Effect<A, E>, signal?: AbortSignal) =>
  signal ? program.pipe(Effect.raceFirst(waitForAbort(signal))) : program

export const windowsGlob = (input: GlobInput, target: FileAccess.Target) =>
  abortable(
    Effect.scoped(
      Effect.gen(function* () {
        const matches: Entry[] = []
        yield* walk(input, target, input.pattern, input.hidden === true, (relative) =>
          Effect.succeed(matches.push(entry(relative)) >= input.limit),
        )
        return matches
      }),
    ),
    input.signal,
  )
// Bun supports scoped regular-expression modifiers, while ripgrep also
// allows flag changes midway through a group. Close at a branch boundary
// and reopen on its other side so alternation keeps its original precedence.
// Translate only syntax, never escaped text, character classes or literals.
function matcherPattern(pattern: string) {
  const modifier = /\(\?([ims]+(?:-[ims]+)?|-[ims]+)\)/y
  const parents: string[] = []
  let mode = ""
  let inside = false
  let out = ""
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i]
    if (char === "\\") {
      const escape = pattern[++i]
      if (!inside && escape === "A") out += "^"
      else if (!inside && escape === "z") out += "$"
      else out += char + (escape ?? "")
      continue
    }
    if (char === "[") inside = true
    if (inside) {
      out += char
      if (char === "]") inside = false
      continue
    }
    if (char === "(") {
      modifier.lastIndex = i
      const flags = modifier.exec(pattern)
      if (flags) {
        if (mode) out += ")"
        const [enable, disable = ""] = flags[1].split("-")
        const [on, off = ""] = mode.split("-")
        const enabled = [..."ims"].filter((c) => enable.includes(c) || (on.includes(c) && !disable.includes(c)))
        const disabled = [..."ims"].filter((c) => disable.includes(c) || (off.includes(c) && !enable.includes(c)))
        mode = enabled.join("") + (disabled.length ? "-" + disabled.join("") : "")
        out += "(?" + mode + ":"
        i = modifier.lastIndex - 1
        continue
      }
      parents.push(mode)
      mode = ""
      if (pattern.startsWith("(?P<", i)) {
        out += "(?<"
        i += 3
        continue
      }
    } else if (char === ")") {
      if (mode) out += ")"
      mode = parents.pop() ?? ""
    } else if (char === "|" && mode) {
      out += ")|(?" + mode + ":"
      continue
    }
    out += char
  }
  return out + (mode ? ")" : "")
}

export class PatternError extends Error {}
// The worker receives only approved text and returns line and column indices.
// Its source is fixed. Keep pattern evaluation off the event loop so timeout
// and cancellation can terminate it even during an expensive match.
const matcher = String.raw`
let expression
onmessage = ({ data }) => {
  if ("pattern" in data) {
    try {
      expression = new RegExp(data.literal ? RegExp.escape(data.pattern) : data.pattern,
        data.caseSensitive === false ? "giu" : "gu")
      postMessage([])
    } catch {
      postMessage(null)
    }
    return
  }
  const found = []
  for (let i = 0; i < data.lines.length; i++) {
    const spans = []
    for (const match of data.lines[i].matchAll(expression)) {
      spans.push([match.index, match[0].length])
      if (spans.length >= data.max) break
    }
    if (spans.length) found.push({ i, spans })
    if (found.length >= data.limit) break
  }
  postMessage(found)
}
`
type Hit = { i: number; spans: [number, number][] }
const query = (worker: Worker, input: object) =>
  Effect.tryPromise(
    () =>
      new Promise<Hit[] | null>((resolve, reject) => {
        worker.onmessage = (event) => resolve(event.data)
        worker.onerror = () => reject(new Error("Pattern worker failed"))
        worker.postMessage(input)
      }),
  )

// Like rg, report offsets in the transcoded UTF-8 stream. Keep unmarked
// bytes untouched, including malformed UTF-8. Buffer only a split BOM and
// let TextDecoder carry incomplete UTF-16 code units across chunks.
function transcodeBOM() {
  let prefix: Uint8Array | undefined = new Uint8Array(0)
  let decoder: TextDecoder | undefined
  return (chunk: Uint8Array) => {
    const stream = chunk.length !== 0
    if (prefix) {
      if (prefix.length) chunk = Buffer.concat([prefix, chunk])
      if (stream && chunk.length < 3) {
        prefix = chunk
        return new Uint8Array(0)
      }
      prefix = undefined
      if (chunk[0] === 0xff && chunk[1] === 0xfe) decoder = new TextDecoder("utf-16le")
      else if (chunk[0] === 0xfe && chunk[1] === 0xff) decoder = new TextDecoder("utf-16be")
      else if (chunk[0] === 0xef && chunk[1] === 0xbb && chunk[2] === 0xbf) return chunk.subarray(3)
    }
    return decoder ? Buffer.from(decoder.decode(chunk, { stream })) : chunk
  }
}

export const windowsGrep = (
  input: GrepInput,
  target: FileAccess.Target,
  preview: (data: { text: string }, start: number) => string,
  max: number,
) =>
  abortable(
    Effect.scoped(
      Effect.gen(function* () {
        const url = yield* Effect.acquireRelease(
          Effect.try(() => URL.createObjectURL(new Blob([matcher], { type: "text/javascript" }))),
          (url) => Effect.sync(() => URL.revokeObjectURL(url)),
        )
        const worker = yield* Effect.acquireRelease(
          Effect.try(() => new Worker(url, { env: {} })),
          (worker) => Effect.sync(() => worker.terminate()),
        )
        const { pattern, literal, caseSensitive } = input
        if (!(yield* query(worker, { pattern: literal ? pattern : matcherPattern(pattern), literal, caseSensitive })))
          return yield* Effect.fail(new PatternError("Invalid regular expression"))
        const matches: Match[] = []
        yield* walk(
          input,
          target,
          input.include,
          true,
          Effect.fnUntraced(function* (relative, bound) {
            if (!bound.files.stream) return yield* changed()
            // Stream over one approved handle. Batch complete lines, keeping a
            // split UTF-8 character or partial line for the next chunk.
            const transcode = transcodeBOM()
            let pending = Buffer.alloc(0)
            let offset = 0
            let line = 1
            yield* bound.files.stream(bound.name).pipe(
              Stream.concat(Stream.make(new Uint8Array(0))),
              Stream.runForEachWhile(
                Effect.fnUntraced(function* (chunk) {
                  const utf8 = transcode(chunk)
                  if (utf8.includes(0)) return false
                  const bytes = Buffer.concat([pending, utf8])
                  const end = chunk.length ? bytes.lastIndexOf(10) + 1 : bytes.length
                  pending = bytes.subarray(end)
                  if (pending.length > 8 * 1024 * 1024) return yield* Effect.fail(new Error("Search line too long"))
                  if (!end) return true
                  const lines = bytes.toString("utf8", 0, end).split("\n")
                  if (lines.at(-1) === "") lines.pop()
                  const hits = yield* query(worker, { lines, max, limit: input.limit - matches.length })
                  let startLine = 0
                  let startByte = 0
                  for (const { i, spans } of hits ?? []) {
                    while (startLine < i) {
                      startByte = bytes.indexOf(10, startByte) + 1
                      startLine++
                    }
                    const value = lines[i]
                    const submatches = spans.map(([at, length]) => {
                      const start = Buffer.byteLength(value.slice(0, at))
                      const text = value.slice(at, at + length)
                      return { text, start, end: start + Buffer.byteLength(text) }
                    })
                    const text = value + (i + 1 < lines.length || bytes[end - 1] === 10 ? "\n" : "")
                    matches.push(
                      Match.make({
                        entry: entry(relative),
                        line: line + i,
                        offset: offset + startByte,
                        text: preview({ text }, submatches[0].start),
                        submatches,
                      }),
                    )
                  }
                  line += lines.length
                  offset += end
                  return matches.length < input.limit
                }),
              ),
            )
            return matches.length >= input.limit
          }),
        )
        return matches
      }),
    ),
    input.signal,
  )
