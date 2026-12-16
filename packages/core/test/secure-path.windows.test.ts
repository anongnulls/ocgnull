import { expect, spyOn, test } from "bun:test"
import { Effect, Stream } from "effect"
import fs from "node:fs/promises"
import path from "node:path"
import { bindLocalPath, localFiles, writeNewLocalStream } from "@opencode/core/environment/local"
import { openFile, openTargetDirectory, openTemporary, resolveLocalPath } from "@opencode/core/environment/secure-path"
import { openWindowsDirectory, windowsChild, windowsFileAccess } from "@opencode/core/environment/secure-path.windows"
import { tmpdir } from "./fixture/tmpdir"

test("Windows children exclude path aliases, devices and named streams", () => {
  const parent = "D:\\workspace"
  for (const name of ["", ".", "..", "a\\b", "a/b", "dir.", "dir ", "CON.txt", "aux", "lpt²", "file:stream"]) {
    expect(() => windowsChild(parent, name)).toThrow()
  }
  expect(windowsChild(parent, "hello 世界.txt")).toBe("D:\\workspace\\hello 世界.txt")
})

test("Windows append pins request append access without overwrite rights", () => {
  const writeData = 0x02
  const appendData = 0x04
  expect(windowsFileAccess("append") & (writeData | appendData)).toBe(appendData)
  expect(windowsFileAccess("write") & (writeData | appendData)).toBe(writeData)
  expect(windowsFileAccess("read") & (writeData | appendData)).toBe(0)
})

const windowsTest = test.skipIf(process.platform !== "win32")

windowsTest("bound local operations can create descendants, append, list, read and remove", async () => {
  await using workspace = await tmpdir()
  const directory = path.join(workspace.path, "new", "nested")
  const file = path.join(directory, "text")
  const { files } = await Effect.runPromise(bindLocalPath(localFiles, file))
  await Effect.runPromise(files.write(file, Buffer.from("hello")))
  await Effect.runPromise(files.append(file, Buffer.from("!")))
  const listing = await Effect.runPromise(bindLocalPath(localFiles, directory))
  expect(await Effect.runPromise(listing.files.list(directory))).toEqual([{ name: "text", type: "file" }])
  expect(Buffer.from((await Effect.runPromise(files.read(file))).bytes).toString()).toBe("hello!")
  await Effect.runPromise(files.remove(file))
  expect(await fs.readdir(directory)).toEqual([])
})

windowsTest("bound reads coexist with an open writer that shares read access", async () => {
  await using workspace = await tmpdir()
  const file = path.join(workspace.path, "shared")
  await fs.writeFile(file, "initial")
  const { files } = await Effect.runPromise(bindLocalPath(localFiles, file))
  const writer = await fs.open(file, "r+")
  try {
    expect(Buffer.from((await Effect.runPromise(files.read(file))).bytes).toString()).toBe("initial")
  } finally {
    await writer.close()
  }
})

windowsTest("directory pins prevent replacement until close and reject junctions", async () => {
  await using workspace = await tmpdir()
  const original = path.join(workspace.path, "original")
  const moved = path.join(workspace.path, "moved")
  const inner = path.join(original, "inner")
  await fs.mkdir(inner, { recursive: true })
  const pin = await openTargetDirectory(await resolveLocalPath(inner))
  try {
    await expect(fs.rename(original, moved)).rejects.toThrow()
  } finally {
    await pin.close()
  }
  await fs.rename(original, moved)
  await fs.symlink(moved, original, "junction")
  await expect(openWindowsDirectory(inner)).rejects.toThrow()
})

windowsTest("a replaced file cannot receive a previously approved read, write or append", async () => {
  await using workspace = await tmpdir()
  const file = path.join(workspace.path, "file")
  await fs.writeFile(file, "first")
  const target = await resolveLocalPath(file)
  await fs.rename(file, file + "-old")
  await fs.writeFile(file, "replacement")
  for (const mode of ["read", "write", "append"] as const) {
    await expect(openFile(target, mode)).rejects.toThrow("changed")
  }
  expect(await fs.readFile(file, "utf8")).toBe("replacement")
})

windowsTest("exclusive publication preserves a protected single-user ACL", async () => {
  await using workspace = await tmpdir()
  const file = path.join(workspace.path, "new")
  const target = await resolveLocalPath(file)
  await Effect.runPromise(writeNewLocalStream(file, Stream.make(Buffer.from("complete")), target))
  expect(await fs.readFile(file, "utf8")).toBe("complete")
  expect(await fs.readdir(workspace.path)).toEqual(["new"])
  const { dlopen } = await import("bun:ffi")
  const api = dlopen("advapi32.dll", {
    GetFileSecurityW: { args: ["ptr", "u32", "ptr", "u32", "ptr"], returns: "i32" },
    OpenProcessToken: { args: ["i64", "u32", "ptr"], returns: "i32" },
    GetTokenInformation: { args: ["i64", "u32", "ptr", "u32", "ptr"], returns: "i32" },
    EqualSid: { args: ["i64", "ptr"], returns: "i32" },
  })
  const kernel = dlopen("kernel32.dll", { CloseHandle: { args: ["i64"], returns: "i32" } })
  try {
    const name = Buffer.from(path.toNamespacedPath(file) + "\0", "utf16le")
    const info = Buffer.alloc(4096)
    expect(api.symbols.GetFileSecurityW(name, 4, info, info.length, Buffer.alloc(4))).toBeTruthy()
    expect(info.readUInt16LE(2) & 0x1004).toBe(0x1004)
    const acl = info.readUInt32LE(16)
    expect(info.readUInt16LE(acl + 4)).toBe(1)
    const ace = acl + 8
    expect(info[ace]).toBe(0) // ACCESS_ALLOWED_ACE_TYPE

    // Query TokenUser from a separately opened process token. A single
    // allow entry for a group or Everyone would not be a private grant.
    const token = Buffer.alloc(8)
    expect(api.symbols.OpenProcessToken(-1n, 8 /* TOKEN_QUERY */, token)).toBeTruthy()
    try {
      const user = Buffer.alloc(256)
      expect(
        api.symbols.GetTokenInformation(token.readBigUInt64LE(), 1, user, user.length, Buffer.alloc(4)),
      ).toBeTruthy()
      expect(api.symbols.EqualSid(user.readBigUInt64LE(), info.subarray(ace + 8))).toBeTruthy()
    } finally {
      kernel.symbols.CloseHandle(token.readBigUInt64LE())
    }
  } finally {
    kernel.close()
    api.close()
  }
})

windowsTest("a failed data descriptor open removes only the newly created private file", async () => {
  await using workspace = await tmpdir()
  const file = path.join(workspace.path, "stage")
  const open = spyOn(fs, "open").mockRejectedValueOnce(new Error("descriptor unavailable"))
  try {
    await expect(openTemporary(file, false, true)).rejects.toThrow("descriptor unavailable")
  } finally {
    open.mockRestore()
  }
  expect(await fs.readdir(workspace.path)).toEqual([])
  await fs.writeFile(file, "independent")
  await expect(openTemporary(file, false, true)).rejects.toThrow()
  expect(await fs.readFile(file, "utf8")).toBe("independent")
})
