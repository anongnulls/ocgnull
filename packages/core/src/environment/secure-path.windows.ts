import fs from "node:fs/promises"
import { win32 as path } from "node:path"

const readAttributes = 0x80
const traverse = 0x20
const readData = 1
const writeData = 2
const appendData = 4
const shareRead = 1
const shareWrite = 2
const openExisting = 3
const backupSemantics = 0x02000000
const openReparsePoint = 0x00200000
const directory = 0x10
const reparsePoint = 0x400

export function windowsFileAccess(mode: "read" | "write" | "append") {
  return readAttributes | (mode === "read" ? readData : mode === "append" ? appendData : writeData)
}

async function kernel32() {
  const { dlopen } = await import("#file-ffi")
  return dlopen("kernel32.dll", {
    CreateFileW: { args: ["ptr", "u32", "u32", "ptr", "u32", "u32", "ptr"], returns: "i64" },
    GetFileInformationByHandle: { args: ["i64", "ptr"], returns: "i32" },
    CloseHandle: { args: ["i64"], returns: "i32" },
  })
}

// Keep the Win32 path used by node:fs equivalent to the extended path used by
// CreateFileW. In particular, never accept reserved devices or named streams.
export function windowsChild(parent: string, name: string) {
  if (
    !name ||
    /[\\/:*?"<>|\0]|[. ]$/.test(name) ||
    /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³]) *(?:\.|$)/i.test(name)
  )
    throw new Error("Invalid Windows path component")
  return path.join(parent, name)
}

// Deny delete sharing on all components and write sharing on directories.
// A regular file can have a concurrent writer. Recheck its no-follow handle
// after opening the data descriptor, before any read, write or truncation.
export async function openWindowsDirectory(value: string) {
  if (!/^[a-z]:\\/i.test(value)) throw new Error("Expected a local drive path")
  const api = await kernel32()
  const handles: bigint[] = []
  let closed = false
  const close = async () => {
    if (closed) return
    closed = true
    for (const handle of handles.reverse()) api.symbols.CloseHandle(handle)
    api.close()
  }
  function pin(file: string, mode: "directory" | "read" | "write" | "append") {
    const isDirectory = mode === "directory"
    const filename = Buffer.from(path.toNamespacedPath(file) + "\0", "utf16le")
    const handle = api.symbols.CreateFileW(
      filename,
      isDirectory ? readAttributes | traverse : windowsFileAccess(mode),
      isDirectory ? shareRead : shareRead | shareWrite,
      null,
      openExisting,
      backupSemantics | openReparsePoint,
      null,
    )
    if (handle === -1n) throw new Error("Cannot pin Windows path")
    handles.push(handle)
    const info = Buffer.alloc(52) // BY_HANDLE_FILE_INFORMATION starts with dwFileAttributes.
    function verify() {
      if (
        closed ||
        !api.symbols.GetFileInformationByHandle(handle, info) ||
        (info.readUInt32LE() & (directory | reparsePoint)) !== (isDirectory ? directory : 0)
      )
        throw new Error("Unexpected Windows file type or reparse point")
    }
    verify()
    return verify
  }
  let current = value.slice(0, 3)
  try {
    pin(current, "directory")
    for (const name of value.slice(3).split("\\").filter(Boolean)) {
      current = windowsChild(current, name)
      // Preserve ENOENT for creation of missing descendants under a pinned parent.
      await fs.lstat(current)
      pin(current, "directory")
    }
    return {
      get fd(): number {
        throw new Error("A Windows directory has no POSIX descriptor")
      },
      pinFile: (name: string, mode: "read" | "write" | "append") => pin(windowsChild(current, name), mode),
      child: (name: string) => windowsChild(current, name),
      stat: (options: { bigint: true }) => fs.lstat(current, options),
      close,
    }
  } catch (error) {
    await close()
    throw error
  }
}
