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

const fileSymbols = {
  CreateFileW: { args: ["ptr", "u32", "u32", "ptr", "u32", "u32", "ptr"], returns: "i64" },
  GetFileInformationByHandle: { args: ["i64", "ptr"], returns: "i32" },
  CloseHandle: { args: ["i64"], returns: "i32" },
} as const

async function kernel32() {
  const { dlopen } = await import("#file-ffi")
  return dlopen("kernel32.dll", fileSymbols)
}

async function stagingApi() {
  const { dlopen } = await import("#file-ffi")
  return dlopen("kernel32.dll", {
    ...fileSymbols,
    LocalFree: { args: ["i64"], returns: "ptr" },
    lstrcpynW: { args: ["ptr", "i64", "i32"], returns: "ptr" },
    SetFileInformationByHandle: { args: ["i64", "i32", "ptr", "u32"], returns: "i32" },
  })
}

async function securityApi() {
  const { dlopen } = await import("#file-ffi")
  return dlopen("advapi32.dll", {
    GetTokenInformation: { args: ["i64", "u32", "ptr", "u32", "ptr"], returns: "i32" },
    ConvertSidToStringSidW: { args: ["i64", "ptr"], returns: "i32" },
    ConvertStringSecurityDescriptorToSecurityDescriptorW: { args: ["ptr", "u32", "ptr", "ptr"], returns: "i32" },
    GetKernelObjectSecurity: { args: ["i64", "u32", "ptr", "u32", "ptr"], returns: "i32" },
    EqualSid: { args: ["i64", "ptr"], returns: "i32" },
  })
}

type Kernel = Awaited<ReturnType<typeof stagingApi>>["symbols"]
type Security = Awaited<ReturnType<typeof securityApi>>["symbols"]

// Allocate a protected DACL with a single allow entry for the process user.
// Both supported Windows runtimes use the 64-bit SECURITY_ATTRIBUTES layout.
function privateAttributes(api: Kernel, security: Security, user: Buffer) {
  const sid = Buffer.alloc(8)
  if (!security.ConvertSidToStringSidW(user.readBigUInt64LE(), sid)) throw new Error("Cannot identify staging user")
  const text = Buffer.alloc(512)
  try {
    api.lstrcpynW(text, sid.readBigUInt64LE(), text.length / 2)
  } finally {
    api.LocalFree(sid.readBigUInt64LE())
  }
  const owner = text.toString("utf16le").split("\0")[0]
  const sddl = Buffer.from(`D:P(A;;FA;;;${owner})\0`, "utf16le")
  const attributes = Buffer.alloc(24)
  attributes.writeUInt32LE(attributes.length)
  if (!security.ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, 1, attributes.subarray(8), null))
    throw new Error("Cannot restrict staging permissions")
  return attributes
}

function verifyPrivateAccess(security: Security, handle: bigint, user: Buffer) {
  // Read back the self-relative descriptor. A volume without ACL support
  // must fail before the first byte is written.
  const info = Buffer.alloc(4096)
  const length = Buffer.alloc(4)
  if (!security.GetKernelObjectSecurity(handle, 4 /* DACL_SECURITY_INFORMATION */, info, info.length, length))
    throw new Error("Cannot verify staging permissions")
  const size = length.readUInt32LE()
  const acl = info.readUInt32LE(16)
  const protectedDacl = 0x1004 // SE_DACL_PROTECTED | SE_DACL_PRESENT
  if (
    (info.readUInt16LE(2) & protectedDacl) !== protectedDacl ||
    acl < 20 ||
    size > info.length ||
    acl + 24 > size ||
    acl + 24 + 4 * info.readUInt8(acl + 17) > size || // SID subauthorities
    info.readUInt16LE(acl + 4) !== 1 ||
    info[acl + 8] !== 0 || // ACCESS_ALLOWED_ACE_TYPE
    !security.EqualSid(user.readBigUInt64LE(), info.subarray(acl + 16))
  )
    throw new Error("Expected a private staging file")
}

/** Win32 ignores POSIX mode bits for access control. Supply permissions to
 * CREATE_NEW itself, then hold the file against replacement until fs.open. */
export async function openPrivateWindowsFile(value: string) {
  if (process.arch !== "x64" && process.arch !== "arm64") throw new Error("Expected 64-bit Windows")
  const kernel = await stagingApi()
  try {
    const { symbols: api } = kernel
    const security = await securityApi()
    try {
      const user = Buffer.alloc(256)
      // GetCurrentProcessToken() and TokenUser.
      if (!security.symbols.GetTokenInformation(-4n, 1, user, user.length, Buffer.alloc(4)))
        throw new Error("Cannot obtain staging identity")
      const filename = Buffer.from(path.toNamespacedPath(value) + "\0", "utf16le")
      const attributes = privateAttributes(api, security.symbols, user)
      const access = 0x30000 | readAttributes // DELETE | READ_CONTROL | FILE_READ_ATTRIBUTES
      let handle: bigint
      try {
        handle = api.CreateFileW(filename, access, shareRead | shareWrite, attributes, 1, openReparsePoint, null)
      } finally {
        api.LocalFree(attributes.readBigUInt64LE(8))
      }
      if (handle === -1n) throw new Error("Cannot create private staging file")
      try {
        verifyPrivateAccess(security.symbols, handle, user)
        const file = await fs.open(value, "r+")
        const info = Buffer.alloc(52)
        if (!api.GetFileInformationByHandle(handle, info) || info.readUInt32LE() & (directory | reparsePoint)) {
          await file.close()
          throw new Error("Unexpected staging file type")
        }
        return file
      } catch (error) {
        // Delete only the handle we just created, never a successor by name.
        if (!api.SetFileInformationByHandle(handle, 4 /* FileDispositionInfo */, Buffer.from([1]), 1))
          throw new Error("Could not remove the empty staging file", { cause: error })
        throw error
      } finally {
        api.CloseHandle(handle)
      }
    } finally {
      security.close()
    }
  } finally {
    kernel.close()
  }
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
