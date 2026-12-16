import { constants as C, type BigIntStats } from "node:fs"
import fs from "node:fs/promises"
import path from "node:path"
import { openPrivateWindowsFile, openWindowsDirectory } from "./secure-path.windows.js"
import { FSUtil } from "@opencode/util/fs-util"

const missing = (cause: unknown) => (cause as NodeJS.ErrnoException)?.code === "ENOENT"
const changed = () => new Error("File or parent changed since resolution. Resolve and authorize the path again.")
const same = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino
const inspect = (name: string) => fs.lstat(name, { bigint: true })

// Darwin checks *every* component of the path in the open syscall. Linux
// walks from an open directory, never following an untrusted component.
const darwin = process.platform === "darwin"
const noFollow = darwin ? 0x20000000 /* O_NOFOLLOW_ANY */ : C.O_NOFOLLOW
const directoryFlags = C.O_DIRECTORY | noFollow
// Darwin O_SEARCH (O_EXEC | O_DIRECTORY) and Linux O_PATH let us traverse a
// known name with search permission alone. Enumeration still requires read.
const traversalFlags = directoryFlags | (darwin ? 0x40000000 : 0x200000)
const listingFlags = directoryFlags | C.O_RDONLY
export type DirectoryHandle = fs.FileHandle | Awaited<ReturnType<typeof openWindowsDirectory>>
const child = (dir: DirectoryHandle, parent: string, name: string) =>
  "child" in dir ? dir.child(name) : path.join(darwin ? parent : `/proc/self/fd/${dir.fd}`, name)

// mkdir, unlink and rename have no no-follow flag. Use the directory
// descriptor directly for these operations on Darwin.
async function darwinAt() {
  const { dlopen } = await import("#file-ffi")
  return dlopen("/usr/lib/libSystem.B.dylib", {
    realpath: { args: ["ptr", "ptr"], returns: "ptr" },
    mkdirat: { args: ["i32", "ptr", "u16"], returns: "i32" },
    linkat: { args: ["i32", "ptr", "i32", "ptr", "i32"], returns: "i32" },
    unlinkat: { args: ["i32", "ptr", "i32"], returns: "i32" },
    renameat: { args: ["i32", "ptr", "i32", "ptr"], returns: "i32" },
  })
}

// Bun can require directory read access when resolving a search-only parent
// on Darwin. The system resolver still checks traversal and resolves aliases.
export async function realLocalPath(value: string) {
  try {
    return await fs.realpath(value)
  } catch (error) {
    if (!darwin || (error as NodeJS.ErrnoException).code !== "EACCES") throw error
    const libc = await darwinAt()
    try {
      const out = Buffer.alloc(1024) // Darwin PATH_MAX, including the NUL.
      if (!libc.symbols.realpath(Buffer.from(value + "\0"), out)) throw error
      const length = out.indexOf(0)
      if (length <= 0) throw error
      return out.toString("utf8", 0, length)
    } finally {
      libc.close()
    }
  }
}

const nameOf = (value: string) => Buffer.from(path.basename(value) + "\0")

async function mkdir(dir: DirectoryHandle, parent: string, name: string) {
  if (!darwin) return fs.mkdir(child(dir, parent, name))
  const libc = await darwinAt()
  try {
    if (libc.symbols.mkdirat(dir.fd, nameOf(name), 0o777) !== 0) throw changed()
  } finally {
    libc.close()
  }
}

export async function renameEntry(dir: DirectoryHandle, from: string, to: string) {
  if (path.dirname(from) !== path.dirname(to)) throw changed()
  if (!darwin) return fs.rename(relativePath(dir, from), relativePath(dir, to))
  const libc = await darwinAt()
  try {
    if (libc.symbols.renameat(dir.fd, nameOf(from), dir.fd, nameOf(to)) !== 0) throw changed()
  } finally {
    libc.close()
  }
}

/** Publish a complete staged file without replacing a concurrent creation. */
export async function linkEntry(dir: DirectoryHandle, from: string, to: string) {
  if (path.dirname(from) !== path.dirname(to)) throw changed()
  if (!darwin) return fs.link(relativePath(dir, from), relativePath(dir, to))
  const libc = await darwinAt()
  try {
    if (libc.symbols.linkat(dir.fd, nameOf(from), dir.fd, nameOf(to), 0) !== 0) throw changed()
  } finally {
    libc.close()
  }
}

export async function unlinkEntry(dir: DirectoryHandle, value: string) {
  if (!darwin) return fs.unlink(relativePath(dir, value))
  const libc = await darwinAt()
  try {
    if (libc.symbols.unlinkat(dir.fd, nameOf(value), 0) !== 0) throw changed()
  } finally {
    libc.close()
  }
}

export interface LocalPath {
  readonly requested: string
  canonical: string
  readonly anchor: string
  readonly parent: BigIntStats
  readonly link?: LocalPath
  /** A regular file occupied a required directory when this path was resolved. */
  readonly hasFileAncestor?: boolean
  directory?: BigIntStats
  file?: BigIntStats
  created?: BigIntStats
  expectedWrite?: BigIntStats
  expectedRemoval?: BigIntStats
}

/** Capture the actual target before asking for permission. Missing components
 * are appended only below a real ancestor. Never treat a dangling link as a
 * prospective regular file. */
export async function resolveLocalPath(requested: string): Promise<LocalPath> {
  const suffix: string[] = []
  let current = requested
  let original: BigIntStats | undefined
  let hasFileAncestor = false
  while (true) {
    const info = await inspect(current).catch((cause) => {
      if (!missing(cause) && (cause as NodeJS.ErrnoException)?.code !== "ENOTDIR") throw cause
    })
    if (!suffix.length) original = info || undefined
    if (info) {
      if (!suffix.length || !info.isFile()) break
      // A patch may remove this file before adding a directory in its place.
      // Keep resolving for that case, but retain the conflict for preflight checks.
      hasFileAncestor = true
    }
    const parent = path.dirname(current)
    if (parent === current) throw changed()
    suffix.unshift(path.basename(current))
    current = parent
  }
  const real = await realLocalPath(current).catch((error) => {
    if (!original?.isSymbolicLink() || !missing(error)) throw error
    // Keep an lstat-able entry for filename recovery, never a creation
    // capability for the missing referent.
    return undefined
  })
  if (!real) {
    const anchor = await realLocalPath(path.dirname(requested))
    const parent = await inspect(anchor)
    if (!parent.isDirectory()) throw changed()
    const canonical = path.join(anchor, path.basename(requested))
    return { requested, canonical, anchor, parent, link: { requested, canonical, anchor, parent, file: original } }
  }
  const canonical = path.join(real, ...suffix)
  const anchor = suffix.length ? real : path.dirname(real)
  const parent = await inspect(anchor)
  const file = suffix.length ? undefined : await inspect(real)
  if (!parent.isDirectory() || file?.isSymbolicLink()) throw changed()
  if (!original?.isSymbolicLink()) return { requested, canonical, anchor, parent, file, hasFileAncestor }
  // An unlink removes the directory entry, never the symlink's referent.
  const source = await realLocalPath(path.dirname(requested))
  const link = {
    requested,
    canonical: path.join(source, path.basename(requested)),
    anchor: source,
    parent: await inspect(source),
    file: original,
  }
  return { requested, canonical, anchor, parent, file, link }
}

/** The descriptor protects the canonical file. Also require the requested
 * name, its containing directory and any final link to retain their bindings.
 * A hard link in another directory can have the same file identity. */
export async function verifyRequested(target: LocalPath, file = target.file) {
  const entry = target.link ?? target
  const parent = await fs.stat(path.dirname(target.requested), { bigint: true })
  if (!same(parent, entry.directory ?? entry.parent)) throw changed()
  const current = await inspect(target.requested).catch((error) => {
    if (!missing(error)) throw error
  })
  const expected = target.link ? target.link.file : file
  if (expected ? !current || !same(expected, current) : current) throw changed()
  if (target.link && file) {
    if ((await realLocalPath(target.requested)) !== target.canonical) throw changed()
    if (!same(file, await fs.stat(target.requested, { bigint: true }))) throw changed()
  }
}

/** Stat-only requests (including zero-length reads) must not report data
 * about a replacement at a previously authorized name. */
export async function checkedStat(target: LocalPath, follow: boolean) {
  const expected = (follow ? target : (target.link ?? target)).file
  const info = follow ? await fs.stat(target.requested, { bigint: true }) : await inspect(target.requested)
  if (!expected || !same(expected, info)) throw changed()
  await verifyRequested(follow ? target : (target.link ?? target))
  return info
}

export async function verifyEntry(dir: DirectoryHandle, target: LocalPath) {
  const entry = await inspect(relativePath(dir, target.canonical)).catch((error) => {
    if (!missing(error)) throw error
  })
  if (target.file ? !entry || !same(target.file, entry) : entry) throw changed()
  return entry
}

/** Update the binding only after the directory mutation succeeds. A replaced
 * link now names its own file, not its former referent. */
export function recordEntry(target: LocalPath, entry: LocalPath, file?: BigIntStats) {
  if (target !== entry) {
    Object.assign(target, entry, { link: undefined, directory: entry.directory })
  }
  target.file = file
  target.created = undefined
  target.expectedWrite = undefined
  target.expectedRemoval = undefined
}

const sameVersion = (a: BigIntStats, b: BigIntStats) =>
  same(a, b) && a.ctimeNs === b.ctimeNs && a.mtimeNs === b.mtimeNs && a.size === b.size

// A prior hunk exclusively created this file after the two names were bound.
// Adopt the new entry only when the destination actually aliases that creation.
async function bindCreatedAlias(from: LocalPath, to: LocalPath, created: BigIntStats) {
  const current = await checkedStat(from, false)
  if (!sameVersion(current, created)) throw changed()
  const dir = await openParent(to, false).catch((error) => {
    if (!missing(error)) throw error
  })
  if (!dir) return
  try {
    const actual = await inspect(relativePath(dir, to.canonical)).catch((error) => {
      if (!missing(error)) throw error
    })
    if (!actual) return
    if (
      !actual.isFile() ||
      actual.nlink !== 1n ||
      !sameVersion(actual, created) ||
      !same(from.directory ?? from.parent, await dir.stat({ bigint: true }))
    )
      throw changed()
    to.file = actual
    from.expectedWrite ??= created
  } finally {
    await dir.close()
  }
}

/** Realpath can retain the original spelling until the rename completes. */
export async function recordRecase(from: LocalPath, to: LocalPath) {
  const current = await checkedStat(to, false)
  to.canonical = path.join(path.dirname(to.canonical), path.basename(to.requested))
  to.file = current
  if (from.created) {
    from.created = current
    to.created = current
  }
}

/** Case-insensitive aliases of one name may be renamed in place. Two
 * differently cased directory entries can instead be distinct hard links. */
export async function sameLocalEntry(from: LocalPath, to: LocalPath) {
  if (!from.link && !to.link && from.created && !to.file && from.requested.toLowerCase() === to.requested.toLowerCase())
    await bindCreatedAlias(from, to, from.created)
  if (
    from.link ||
    to.link ||
    !from.file?.isFile() ||
    !to.file?.isFile() ||
    !same(from.file, to.file) ||
    !same(from.directory ?? from.parent, to.directory ?? to.parent)
  )
    return false
  if (from.file.nlink === 1n || path.basename(from.canonical) === path.basename(to.canonical)) return true
  const dir = await openParent(from, false)
  try {
    const parent = process.platform === "linux" ? `/proc/self/fd/${dir.fd}` : path.dirname(from.canonical)
    const names = await fs.readdir(parent)
    return !(names.includes(path.basename(from.requested)) && names.includes(path.basename(to.requested)))
  } finally {
    await dir.close()
  }
}

/** Revalidate both names and the file version captured before an operation.
 * Opening a read descriptor can refresh target.file while a stream is hashed. */
export async function verifyFileVersion(target: LocalPath, expected: BigIntStats | undefined) {
  if (!expected || !sameVersion(expected, await verifyFormatterTarget(target))) throw changed()
  return expected
}

/** A move may format a different path from the one it will remove. Check
 * the source version from the read (or a previous hunk's completed write)
 * before saving. For a shared inode the save itself changes that version,
 * so guard the descriptor and use its post-write stat for removal. */
export async function guardMoveSource(source: LocalPath, written?: LocalPath) {
  const expected = await verifyFileVersion(source, source.file)
  if (written?.file && same(expected, written.file)) {
    // Removing the original name would also break a destination that
    // reaches it through an alias, rather than a separate hard link.
    if (!source.link && written !== source && source.canonical === written.canonical) throw changed()
    written.expectedWrite ??= expected
    return written
  }
  return source
}

/** Removing one of two hard links changes ctime on the surviving file.
 * Accept only that link-count transition on the same unmodified file. */
export async function recordHardLinkMove(destination: LocalPath) {
  const before = destination.file
  const after = await verifyFormatterTarget(destination)
  if (!before || after.nlink !== before.nlink - 1n || after.mtimeNs !== before.mtimeNs || after.size !== before.size)
    throw changed()
  destination.file = after
}

export async function changeEntry(target: LocalPath, to?: string) {
  const entry = target.link ?? target
  const dir = await openParent(entry, false)
  try {
    await verifyRequested(entry)
    const current = await verifyEntry(dir, entry)
    if (to !== undefined) {
      // The patch tool uses move only to change the case of one name.
      if (target.requested.toLowerCase() !== to.toLowerCase()) throw changed()
      const destination = await resolveLocalPath(to)
      if (!(await sameLocalEntry(target, destination))) throw changed()
      await verifyEntry(dir, destination)
      await renameEntry(dir, entry.canonical, path.join(path.dirname(entry.canonical), path.basename(to)))
    } else {
      if (target.expectedRemoval) {
        const version = target.link ? await checkedStat(target, true) : current
        if (!version || !sameVersion(version, target.expectedRemoval)) throw changed()
      }
      await unlinkEntry(dir, entry.canonical)
      recordEntry(target, entry)
    }
  } finally {
    await dir.close()
  }
}

export function openTemporary(file: string, existing: boolean, privateOutput = false) {
  if (privateOutput && process.platform === "win32") return openPrivateWindowsFile(file)
  return fs.open(file, noFollow | C.O_WRONLY | C.O_CREAT | C.O_EXCL, existing || privateOutput ? 0o600 : 0o666)
}

async function openDirectory(value: string, listing = false): Promise<DirectoryHandle> {
  if (process.platform === "win32") return openWindowsDirectory(value)
  if (darwin) return fs.open(value, listing ? listingFlags : traversalFlags)
  if (process.platform !== "linux") throw new Error("Secure directory access unavailable on this platform")
  const components = value.split("/").filter(Boolean)
  const flags = (last: boolean) => (listing && last ? listingFlags : traversalFlags)
  let handle = await fs.open("/", flags(components.length === 0))
  try {
    for (const [index, component] of components.entries()) {
      const previous = handle
      handle = await fs.open(child(previous, "", component), flags(index === components.length - 1))
      await previous.close()
    }
    return handle
  } catch (error) {
    await handle.close()
    throw error
  }
}

export async function openTargetDirectory(target: LocalPath) {
  if (!target.file?.isDirectory()) return openParent(target, false)
  const handle = await openDirectory(target.canonical, true)
  try {
    await verifyRequested(target)
    if (!same(await handle.stat({ bigint: true }), target.file)) throw changed()
    return handle
  } catch (error) {
    await handle.close()
    throw error
  }
}

export async function openParent(target: LocalPath, create: boolean) {
  let dir = await openDirectory(target.anchor)
  try {
    if (!same(await dir.stat({ bigint: true }), target.parent)) throw changed()
    const relative = path.relative(target.anchor, path.dirname(target.canonical))
    const components = relative.split(path.sep).filter(Boolean)
    if (create && components.length) {
      // Check the requested ancestor before creating missing descendants.
      const ancestor = components.reduce((value) => path.dirname(value), path.dirname(target.requested))
      if (!same(await fs.stat(ancestor, { bigint: true }), target.parent)) throw changed()
    }
    let parent = target.anchor
    for (const component of components) {
      const previous = dir
      const next = child(previous, parent, component)
      const descend = () => (process.platform === "win32" ? openWindowsDirectory(next) : fs.open(next, traversalFlags))
      dir = await descend().catch(async (error) => {
        if (!create || !missing(error)) throw error
        await mkdir(previous, parent, component)
        return descend()
      })
      await previous.close()
      parent = path.join(parent, component)
    }
    if (relative) {
      // Remember the immediate parent once a prospective path has been created.
      const current = await dir.stat({ bigint: true })
      if (target.directory && !same(target.directory, current)) throw changed()
      target.directory = current
    }
    return dir
  } catch (error) {
    await dir.close()
    throw error
  }
}

export function relativePath(dir: DirectoryHandle, value: string) {
  return child(dir, path.dirname(value), path.basename(value))
}

export async function openFile(target: LocalPath, mode: "read" | "write" | "append") {
  if (target.link && !target.file) {
    if (mode === "read") throw Object.assign(new Error("Missing symlink referent"), { code: "ENOENT" })
    throw changed()
  }
  const dir = await openParent(target, mode === "write")
  try {
    await verifyRequested(target)
    const writing = mode !== "read"
    const flags =
      noFollow |
      C.O_NONBLOCK |
      (writing ? C.O_WRONLY : C.O_RDONLY) |
      (mode === "append" ? C.O_APPEND : 0) |
      (writing && !target.file ? C.O_CREAT | C.O_EXCL : 0)
    // Create missing files exclusively. For an existing Windows file, also
    // hold the leaf without following a reparse point until fstat succeeds.
    const verify = target.file && "pinFile" in dir ? dir.pinFile(path.basename(target.canonical), mode) : undefined
    const handle = await fs.open(relativePath(dir, target.canonical), flags)
    try {
      await verifyRequested(target, target.file ?? (await handle.stat({ bigint: true })))
      const info = await handle.stat({ bigint: true })
      verify?.()
      if (!info.isFile() || (target.file ? !same(info, target.file) : !writing)) throw changed()
      // Do not truncate before checking the descriptor. Remember our own
      // creation for follow-up operations such as streaming appends.
      if (mode === "write") {
        const expected = target.expectedWrite
        if (expected && !sameVersion(info, expected)) throw changed()
        await handle.truncate(0)
        target.expectedWrite = undefined
      }
      target.file = info
      return handle
    } catch (error) {
      await handle.close()
      throw error
    }
  } finally {
    await dir.close()
  }
}

/** Recheck the approved name and the canonical entry independently. A
 * changed alias must never redirect a formatter to a different file. */
export async function verifyFormatterTarget(target: LocalPath) {
  const current = await checkedStat(target, true)
  if (!current.isFile()) throw changed()
  if (target.link) await checkedStat(target, false)
  const dir = await openParent(target, false)
  try {
    await verifyEntry(dir, target)
    return current
  } finally {
    await dir.close()
  }
}

/** A trusted formatter may replace the file atomically. Accept only the
 * same name in the approved directory, never a link or another destination. */
export async function acceptFormatterReplacement(target: LocalPath) {
  const dir = await openParent(target, false)
  try {
    const next = await inspect(relativePath(dir, target.canonical))
    if (!target.file || !same(target.file, next)) {
      if (!next.isFile() || next.nlink !== 1n || (await realLocalPath(target.requested)) !== target.canonical)
        throw changed()
    }
    if (target.link) await checkedStat(target, false)
    await checkedStat({ ...target, file: next }, true)
    target.file = next
  } finally {
    await dir.close()
  }
}

export async function readWorkspaceFile(root: string, value: string, maxBytes?: number) {
  const requested = path.resolve(root, value)
  if (!FSUtil.contains(root, requested)) throw new Error("Path outside workspace")
  const workspace = await realLocalPath(root)
  const target = await resolveLocalPath(requested)
  if (!FSUtil.contains(workspace, target.canonical)) throw new Error("Path outside workspace")
  const handle = await openFile(target, "read")
  try {
    if (maxBytes === undefined) return await handle.readFile("utf8")
    const buffer = Buffer.alloc(maxBytes + 1)
    let offset = 0
    while (offset <= maxBytes) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset)
      if (!bytesRead) return buffer.toString("utf8", 0, offset)
      offset += bytesRead
    }
    throw new Error("File exceeds size limit")
  } finally {
    await handle.close()
  }
}
