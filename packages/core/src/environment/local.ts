import { randomUUID } from "node:crypto"
import type { BigIntStats } from "node:fs"
import fs from "node:fs/promises"
import path from "node:path"
import { Context, Effect, Stream } from "effect"
import type { ChildProcessSpawner } from "effect/process/ChildProcessSpawner"
import {
  type LocalPath,
  changeEntry,
  checkedStat,
  linkEntry,
  openFile,
  openParent,
  openTargetDirectory,
  openTemporary,
  realLocalPath,
  recordEntry,
  relativePath,
  renameEntry,
  resolveLocalPath,
  unlinkEntry,
  verifyEntry,
  verifyFileVersion,
  verifyRequested,
} from "./secure-path.js"
import type { Driver } from "./driver.js"
import {
  Failed,
  isValidReadRange,
  NotFound,
  paginate,
  WrongKind,
  type FileInfo,
  type Files,
  type FileType,
} from "./files.js"

const STREAM_CHUNK_BYTES = 64 * 1024

// A permission decision belongs to one target and one invocation, not to
// every concurrent request for the same path. Preserve driver decorators.
const approved = Context.Reference<LocalPath | undefined>("@opencode/Environment/ApprovedPath", {
  defaultValue: () => undefined,
})

const bindings = new WeakMap<Files, { target: LocalPath; files: Files }>()
export const localBinding = (files: Files) => bindings.get(files)?.target

export const verifyLocalVersion = (files: Files, expected: BigIntStats | undefined) => {
  const target = localBinding(files)
  return target ? attempt(target.requested, () => verifyFileVersion(target, expected)).pipe(Effect.asVoid) : Effect.void
}

export const bindLocalPath = (source: Files, value: string) =>
  attempt(value, async () => {
    // A nested binding must replace the old provider so its target wins.
    const files = bindings.get(source)?.files ?? source
    const target = await resolveLocalPath(value)
    const bind = Effect.provideService(approved, target)
    const bound: Files = {
      ...files,
      stat: (name) => bind(files.stat(name)),
      read: (name, range) => bind(files.read(name, range)),
      write: (name, bytes) => bind(files.write(name, bytes)),
      append: (name, bytes) => bind(files.append(name, bytes)),
      list: (name) => bind(files.list(name)),
      remove: (name) => bind(files.remove(name)),
      move: (from, to) => bind(files.move(from, to)),
      stream:
        files.stream && ((name, options) => Stream.provideService(files.stream!(name, options), approved, target)),
      writeStream: files.writeStream && ((name, chunks) => bind(files.writeStream!(name, chunks))),
    }
    bindings.set(bound, { target, files })
    return { canonical: target.canonical, files: bound }
  })

const binding = (value: string) => Effect.map(approved, (target) => (target?.requested === value ? target : undefined))

const openRead = (value: string, target?: LocalPath) => (target ? openFile(target, "read") : fs.open(value, "r"))

const put = (value: string, bytes: Uint8Array, mode: "write" | "append") =>
  Effect.flatMap(binding(value), (target) =>
    attempt(value, async () => {
      if (!target) {
        if (mode === "append") return fs.appendFile(value, bytes)
        await fs.mkdir(path.dirname(value), { recursive: true })
        return fs.writeFile(value, bytes)
      }
      const created = !target.file || target.created !== undefined
      const handle = await openFile(target, mode)
      try {
        await writeAll(handle, bytes)
        // Later patch operations must compare against our completed write.
        target.file = await handle.stat({ bigint: true })
        if (created) target.created = target.file
        await verifyRequested(target)
      } finally {
        await handle.close()
      }
    }),
  )

/**
 * The host filesystem binding. Deliberately raw node:fs rather than effect's
 * FileSystem service or FSUtil: the contract needs lstat semantics (stat
 * reports "symlink"), and effect's node FileSystem stat always follows
 * symlinks. Nothing above the environment seam touches node:fs.
 */
export const localFiles: Files = {
  read: (value, range) =>
    Effect.gen(function* () {
      if (range !== undefined && !isValidReadRange(range)) {
        return yield* new Failed({ path: value, cause: new Error("Invalid read range") })
      }
      const info = yield* stat(value, true)
      if (info.type !== "file") return yield* new WrongKind({ path: value, actual: info.type })
      const target = yield* binding(value)
      // Zero-size entries may be procfs/sysfs pseudo-files whose contents only materialize on read.
      const limit =
        range === undefined
          ? undefined
          : info.size > 0
            ? Math.max(0, Math.min(range.length, info.size - range.offset))
            : Math.min(range.length, Number.MAX_SAFE_INTEGER - range.offset)
      if (limit === 0) return { info, bytes: new Uint8Array(0) }
      const bytes = yield* attempt(
        value,
        async () => {
          const handle = await openRead(value, target)
          try {
            if (range === undefined || limit === undefined) return await handle.readFile()
            return info.size > 0
              ? await readRange(handle, range.offset, limit)
              : await readUnknownRange(handle, range.offset, limit)
          } finally {
            await handle.close()
          }
        },
        true,
      )
      return { info, bytes }
    }),
  stat: (value) => stat(value, false),
  list: (value) =>
    Effect.gen(function* () {
      const info = yield* stat(value, true)
      if (info.type !== "directory") return yield* new WrongKind({ path: value, actual: info.type })
      const target = yield* binding(value)
      const entries = yield* attempt(
        value,
        async () => {
          if (!target) return fs.readdir(value, { withFileTypes: true })
          if (!target.file?.isDirectory()) throw new Error("Directory changed since resolution")
          const dir = await openTargetDirectory(target)
          try {
            const root = process.platform === "linux" ? `/proc/self/fd/${dir.fd}` : target.canonical
            const entries = await fs.readdir(root, { withFileTypes: true })
            if (process.platform === "darwin") await (await openTargetDirectory(target)).close()
            return entries
          } finally {
            await dir.close()
          }
        },
        true,
      )
      return entries.map((entry) => ({ name: entry.name, type: fileType(entry) }))
    }),
  write: (value, bytes) => put(value, bytes, "write"),
  remove: (value) =>
    Effect.flatMap(binding(value), (target) =>
      attempt(value, () => (target ? changeEntry(target) : fs.rm(value, { recursive: true, force: true }))),
    ),
  move: (from, to) =>
    Effect.gen(function* () {
      yield* stat(from, false)
      const target = yield* binding(from)
      if (target) return yield* attempt(from, () => changeEntry(target, to))
      const destination = yield* stat(to, false).pipe(
        Effect.map((info) => (info.type === "directory" ? path.join(to, path.basename(from)) : to)),
        Effect.catchIf(
          (error) => error instanceof NotFound,
          () => Effect.succeed(to),
        ),
      )
      yield* attempt(from, () => fs.rename(from, destination))
    }),
  mkdir: (value) => attempt(value, () => fs.mkdir(value, { recursive: true }).then(() => undefined)),
  append: (value, bytes) => put(value, bytes, "append"),
  realpath: (value) => attempt(value, () => realLocalPath(value), true),
  stream: (value, options) =>
    options?.bytesToRead !== undefined && options.bytesToRead <= 0
      ? Stream.empty
      : Stream.unwrap(
          Effect.map(
            Effect.acquireRelease(
              Effect.flatMap(binding(value), (target) => attempt(value, () => openRead(value, target), true)),
              (handle) => Effect.tryPromise(() => handle.close()).pipe(Effect.ignore),
            ),
            (handle) =>
              paginate(options, STREAM_CHUNK_BYTES, (offset, length) =>
                attempt(value, () => readRange(handle, offset, length), true),
              ),
          ),
        ),
  writeStream: (value, chunks) => Effect.flatMap(binding(value), (target) => writeTargetStream(value, chunks, target)),
}

interface NewStreamOptions {
  readonly id?: string
  readonly onWarning?: (message: string) => void
  readonly onUnverified?: (message: string) => void
}

export function localStagingPath(value: string, id: string) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id))
    throw new Error("Invalid staging identifier")
  return path.join(path.dirname(value), `.opencode-copy-${id}.tmp`)
}

/** Stage new output next to its bound destination. Publishing by hard link
 * keeps a stream interruption invisible at the requested name and refuses
 * a successor that wins the race to create it. */
export const writeNewLocalStream = <E>(
  value: string,
  chunks: Stream.Stream<Uint8Array, E>,
  target: LocalPath,
  options: NewStreamOptions = {},
) =>
  target.requested !== value || target.file || target.link
    ? Effect.fail(new Failed({ path: value, cause: new Error("Expected an absent local output") }))
    : writeTargetStream(value, chunks, target, options)

const writeTargetStream = <E>(
  value: string,
  chunks: Stream.Stream<Uint8Array, E>,
  target?: LocalPath,
  create?: NewStreamOptions,
) =>
  Effect.gen(function* () {
    // A copy replaces the directory entry, even when a final link is dangling.
    const entry = target?.link ?? target
    let moved = false
    yield* Effect.scoped(
      Effect.gen(function* () {
        const dir = entry
          ? yield* Effect.acquireRelease(
              attempt(value, () => openParent(entry, !!create)),
              (dir) => Effect.tryPromise(() => dir.close()).pipe(Effect.ignore),
            )
          : undefined
        if (entry) yield* attempt(value, () => verifyRequested(entry))
        const destination = dir && entry ? relativePath(dir, entry.canonical) : value
        const stage = yield* attempt(value, async () =>
          localStagingPath(entry?.canonical ?? value, create?.id ?? randomUUID()),
        )
        const temporary = dir ? relativePath(dir, stage) : stage
        let identity: BigIntStats | undefined
        const cleanup = async () => {
          if (!dir || !entry) return fs.rm(temporary, { force: true })
          try {
            // A name alone is not evidence that the file is still ours.
            if (!identity) throw new Error("Missing staged file identity")
            if (moved) await verifyEntry(dir, entry)
            await verifyEntry(dir, { ...entry, canonical: stage, file: identity })
            await unlinkEntry(dir, temporary)
          } catch {
            create?.onWarning?.(
              `Could not safely remove the temporary file at ${stage}. Inspect it before manual cleanup.`,
            )
          }
        }
        // Interrupted video stages and replacements of restricted files stay private (0600).
        const handle = yield* Effect.acquireRelease(
          Effect.uninterruptible(
            attempt(temporary, async () => {
              const initial = await fs.lstat(destination).catch(() => undefined)
              return openTemporary(temporary, initial?.isFile() === true, !!create)
            }),
          ),
          (file) => closeStagedFile(file, temporary, moved, cleanup),
        )
        if (entry) identity = yield* attempt(value, () => handle.stat({ bigint: true }))
        yield* Stream.runForEach(chunks, (bytes) =>
          bytes.length === 0 ? Effect.void : Effect.uninterruptible(attempt(temporary, () => writeAll(handle, bytes))),
        )
        yield* Effect.uninterruptible(
          attempt(value, async () => {
            const existing = await fs.lstat(destination).catch(() => undefined)
            // Permission bits only: a replaced file's setuid, setgid and sticky bits are never carried over.
            if (!create && existing?.isFile() && process.platform !== "win32") await handle.chmod(existing.mode & 0o777)
            const staged = await handle.stat({ bigint: true })
            await handle.close()
            if (dir && entry) {
              await verifyEntry(dir, { ...entry, canonical: temporary, file: staged })
              await verifyRequested(entry)
              await verifyEntry(dir, entry)
              if (create) await linkEntry(dir, temporary, destination)
              else await renameEntry(dir, temporary, destination)
            } else await fs.rename(temporary, destination)
            // The exclusive link commits publication. A cleanup failure must
            // neither revoke the saved result nor retry deletion by name.
            moved = true
            if (entry && target) {
              recordEntry(target, entry, staged)
              if (create) await cleanup().catch(() => undefined)
              try {
                target.file = await checkedStat(target, true)
              } catch (error) {
                // Publication committed. An inaccessible or changed name is
                // distinct from a leftover staging link and needs inspection.
                if (!create?.onUnverified) throw error
                create.onUnverified(
                  `Published ${value}, but could not verify it afterward. Inspect the destination before retrying.`,
                )
              }
            }
          }),
        )
      }),
    )
  })

export const makeLocalDriver = (spawner: ChildProcessSpawner["Service"]): Driver => ({
  spawner,
  overrides: localFiles,
})

/**
 * Closes a staged replacement's handle and removes its temporary file unless it was moved into place. A close that fails,
 * which `Effect.promise` would turn into a defect `Effect.ignore` cannot catch, still removes the file.
 */
export const closeStagedFile = (
  file: Pick<fs.FileHandle, "close">,
  temporary: string,
  moved: boolean,
  cleanup: () => Promise<void> = () => fs.rm(temporary, { force: true }),
) =>
  Effect.tryPromise(() => file.close()).pipe(
    Effect.ignore,
    Effect.ensuring(moved ? Effect.void : Effect.tryPromise(cleanup).pipe(Effect.ignore)),
  )

const writeAll = async (handle: fs.FileHandle, bytes: Uint8Array) => {
  let offset = 0
  while (offset < bytes.length) {
    const written = await handle.write(bytes, offset, bytes.length - offset)
    if (written.bytesWritten === 0) throw new Error("Short write to temporary file")
    offset += written.bytesWritten
  }
}

const readRange = async (handle: fs.FileHandle, offset: number, length: number) => {
  if (length <= 0) return new Uint8Array(0)
  const buffer = new Uint8Array(length)
  let read = 0
  while (read < length) {
    const chunk = await handle.read(buffer, read, length - read, offset + read)
    if (chunk.bytesRead === 0) break
    read += chunk.bytesRead
  }
  return read === length ? buffer : buffer.subarray(0, read)
}

const readUnknownRange = async (handle: fs.FileHandle, offset: number, length: number) => {
  const chunks: Uint8Array[] = []
  let total = 0
  while (total < length) {
    const size = Math.min(STREAM_CHUNK_BYTES, length - total)
    const scratch = new Uint8Array(size)
    const chunk = await handle.read(scratch, 0, size, offset + total)
    if (chunk.bytesRead === 0) break
    chunks.push(chunk.bytesRead === size ? scratch : scratch.slice(0, chunk.bytesRead))
    total += chunk.bytesRead
  }
  if (chunks.length <= 1) return chunks[0] ?? new Uint8Array(0)
  const buffer = new Uint8Array(total)
  let pos = 0
  for (const chunk of chunks) {
    buffer.set(chunk, pos)
    pos += chunk.byteLength
  }
  return buffer
}

const stat = (value: string, follow: boolean) =>
  Effect.flatMap(binding(value), (target) =>
    attempt(
      value,
      async () => {
        const stats = target ? await checkedStat(target, follow) : await (follow ? fs.stat(value) : fs.lstat(value))
        return { type: fileType(stats), size: Number(stats.size), mtimeMs: Number(stats.mtimeMs) } satisfies FileInfo
      },
      true,
    ),
  )

const fileType = (entry: { isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean }): FileType => {
  if (entry.isFile()) return "file"
  if (entry.isDirectory()) return "directory"
  if (entry.isSymbolicLink()) return "symlink"
  return "other"
}

function attempt<A>(value: string, run: () => Promise<A>): Effect.Effect<A, Failed>
function attempt<A>(value: string, run: () => Promise<A>, missing: true): Effect.Effect<A, NotFound | Failed>
function attempt<A>(value: string, run: () => Promise<A>, missing = false) {
  return Effect.tryPromise({
    try: run,
    catch: (cause) =>
      missing && isMissing(cause) ? new NotFound({ path: value }) : new Failed({ path: value, cause }),
  })
}

const isMissing = (cause: unknown) =>
  cause !== null &&
  typeof cause === "object" &&
  "code" in cause &&
  (cause.code === "ENOENT" || cause.code === "ENOTDIR")
