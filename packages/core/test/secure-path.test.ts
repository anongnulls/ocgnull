import { expect, test } from "bun:test"
import { Effect, Stream } from "effect"
import { bindLocalPath, localBinding, localFiles } from "@opencode/core/environment/local"
import fs from "node:fs/promises"
import path from "node:path"
import {
  acceptFormatterReplacement,
  changeEntry,
  openFile,
  readWorkspaceFile,
  resolveLocalPath,
  sameLocalEntry,
} from "@opencode/core/environment/secure-path"
import { tmpdir } from "./fixture/tmpdir"

test("workspace reads allow local aliases and reject escapes and oversized files", async () => {
  if (process.platform === "win32") return
  await using workspace = await tmpdir()
  await using outside = await tmpdir()
  await fs.writeFile(path.join(workspace.path, "local"), "text")
  await fs.writeFile(path.join(outside.path, "external"), "private")
  await fs.symlink("local", path.join(workspace.path, "alias"))
  await fs.symlink(outside.path, path.join(workspace.path, "elsewhere"))
  expect(await readWorkspaceFile(workspace.path, "alias", 4)).toBe("text")
  await expect(readWorkspaceFile(workspace.path, "local", 3)).rejects.toThrow("size limit")
  await expect(readWorkspaceFile(workspace.path, "elsewhere/external")).rejects.toThrow("outside workspace")
  await expect(readWorkspaceFile(workspace.path, path.join(outside.path, "external"))).rejects.toThrow(
    "outside workspace",
  )
})

test("replacing an approved regular file cannot redirect a read, write, append or deletion", async () => {
  if (process.platform === "win32") return
  await using workspace = await tmpdir()
  const file = path.join(workspace.path, "file")
  await fs.writeFile(file, "first")
  const target = await resolveLocalPath(file)
  await fs.rename(file, file + "-old")
  await fs.writeFile(file, "replacement")
  for (const mode of ["read", "write", "append"] as const) {
    await expect(openFile(target, mode)).rejects.toThrow("changed")
  }
  await expect(changeEntry(target)).rejects.toThrow("changed")
  expect(await fs.readFile(file, "utf8")).toBe("replacement")
})

test("a replacement from a formatter must not redirect subsequent reads to a link", async () => {
  if (process.platform === "win32") return
  await using workspace = await tmpdir()
  const file = path.join(workspace.path, "file")
  await fs.writeFile(file, "first")
  const target = await resolveLocalPath(file)
  await fs.rename(file, file + "-old")
  await fs.symlink(file + "-old", file)
  await expect(acceptFormatterReplacement(target)).rejects.toThrow("changed")
  await fs.unlink(file)
  const other = path.join(workspace.path, "other")
  await fs.writeFile(other, "protected")
  await fs.link(other, file)
  await expect(acceptFormatterReplacement(target)).rejects.toThrow("changed")
})

test("formatter output cannot refresh a replaced alias even if it still resolves to the same name", async () => {
  if (process.platform === "win32") return
  await using workspace = await tmpdir()
  const file = path.join(workspace.path, "file")
  const alias = path.join(workspace.path, "alias")
  await fs.writeFile(file, "first")
  await fs.symlink(file, alias)
  const target = await resolveLocalPath(alias)
  const original = target.file
  await fs.writeFile(file + ".new", "replacement")
  await fs.rename(file + ".new", file)
  await fs.symlink(file, alias + ".new")
  await fs.rename(alias + ".new", alias)
  await expect(acceptFormatterReplacement(target)).rejects.toThrow("changed")
  expect(target.file).toBe(original)
})

test("dangling symlinks keep entry metadata but cannot create or modify their missing referent", async () => {
  if (process.platform === "win32") return
  await using workspace = await tmpdir()
  const file = path.join(workspace.path, "alias")
  const missing = path.join(workspace.path, "missing")
  await fs.symlink(missing, file)
  const { files } = await Effect.runPromise(bindLocalPath(localFiles, file))
  expect(await Effect.runPromise(files.stat(file))).toMatchObject({ type: "symlink" })
  expect(await Effect.runPromise(Effect.flip(files.read(file)))).toMatchObject({ _tag: "Environment.NotFound" })
  expect(await Effect.runPromise(Effect.isFailure(files.write(file, Buffer.from("data"))))).toBe(true)
  expect(await fs.readdir(workspace.path)).toEqual(["alias"])
})

for (const link of [false, true]) {
  test(`a bound stream replacement refreshes the ${link ? "link entry" : "regular file"} identity`, async () => {
    if (link && process.platform === "win32") return
    await using workspace = await tmpdir()
    const file = path.join(workspace.path, "destination")
    const original = link ? path.join(workspace.path, "original") : file
    await fs.writeFile(original, "old")
    if (link) await fs.symlink(original, file)
    const { files } = await Effect.runPromise(bindLocalPath(localFiles, file))
    await Effect.runPromise(files.writeStream!(file, Stream.make(Buffer.from("new"))))
    expect(await Effect.runPromise(files.stat(file))).toMatchObject({ type: "file" })
    expect(Buffer.from((await Effect.runPromise(files.read(file))).bytes).toString()).toBe("new")
    if (link) expect(await fs.readFile(original, "utf8")).toBe("old")
  })
}

test("a bound removal allows exclusive re-creation but refuses an intervening file", async () => {
  await using workspace = await tmpdir()
  const file = path.join(workspace.path, "file")
  await fs.writeFile(file, "old")
  const { files } = await Effect.runPromise(bindLocalPath(localFiles, file))
  await Effect.runPromise(files.remove(file))
  await Effect.runPromise(files.write(file, Buffer.from("new")))
  expect(await fs.readFile(file, "utf8")).toBe("new")
  await Effect.runPromise(files.remove(file))
  await fs.writeFile(file, "intervening")
  expect(await Effect.runPromise(Effect.isFailure(files.write(file, Buffer.from("blocked"))))).toBe(true)
  expect(await fs.readFile(file, "utf8")).toBe("intervening")
})

test("known file traversal through a search-only directory does not permit listing", async () => {
  if (process.platform === "win32" || process.getuid?.() === 0) return
  await using workspace = await tmpdir()
  const file = path.join(workspace.path, "file")
  await fs.writeFile(file, "fixture")
  await fs.chmod(workspace.path, 0o100)
  try {
    expect(await readWorkspaceFile(workspace.path, file)).toBe("fixture")
    const known = await Effect.runPromise(bindLocalPath(localFiles, file))
    await Effect.runPromise(known.files.write(file, Buffer.from("updated")))
    expect(await fs.readFile(file, "utf8")).toBe("updated")
    const { files } = await Effect.runPromise(bindLocalPath(localFiles, workspace.path))
    expect(await Effect.runPromise(Effect.isFailure(files.list(workspace.path)))).toBe(true)
  } finally {
    await fs.chmod(workspace.path, 0o700)
  }
})

test("binding a child of an already bound directory retains the child identity", async () => {
  await using workspace = await tmpdir()
  const file = path.join(workspace.path, "child")
  await fs.writeFile(file, "first")
  const root = await Effect.runPromise(bindLocalPath(localFiles, workspace.path))
  const child = await Effect.runPromise(bindLocalPath(root.files, file))
  await fs.rename(file, file + "-old")
  await fs.writeFile(file, "replacement")
  expect(await Effect.runPromise(Effect.isFailure(child.files.read(file)))).toBe(true)
})

test("a stream replacement rejects a changed dangling link", async () => {
  if (process.platform === "win32") return
  await using workspace = await tmpdir()
  const file = path.join(workspace.path, "alias")
  await fs.symlink("missing", file)
  const { files } = await Effect.runPromise(bindLocalPath(localFiles, file))
  await fs.rename(file, file + "-old")
  await fs.symlink("other", file)
  expect(await Effect.runPromise(Effect.isFailure(files.writeStream!(file, Stream.make(Buffer.from("new")))))).toBe(
    true,
  )
  expect(await fs.readlink(file)).toBe("other")
})

test("a case-only rename cannot change the approved parent", async () => {
  if (process.platform !== "linux") return
  await using workspace = await tmpdir()
  const file = path.join(workspace.path, "src", "x")
  const other = path.join(workspace.path, "Src", "X")
  await fs.mkdir(path.dirname(file))
  await fs.mkdir(path.dirname(other))
  await fs.writeFile(file, "first")
  await fs.writeFile(other, "second")
  await expect(changeEntry(await resolveLocalPath(file), other)).rejects.toThrow("changed")
  expect(await fs.readFile(file, "utf8")).toBe("first")
  expect(await fs.readFile(other, "utf8")).toBe("second")
})

test("failed staging leaves the original binding and file intact", async () => {
  await using workspace = await tmpdir()
  const file = path.join(workspace.path, "original")
  await fs.writeFile(file, "old")
  const { files } = await Effect.runPromise(bindLocalPath(localFiles, file))
  const chunks = Stream.concat(Stream.make(Buffer.from("partial")), Stream.fail("aborted"))
  expect(await Effect.runPromise(Effect.flip(files.writeStream!(file, chunks)))).toBe("aborted")
  expect(Buffer.from((await Effect.runPromise(files.read(file))).bytes).toString()).toBe("old")
  expect(await fs.readdir(workspace.path)).toEqual(["original"])
})

test("removing a symlink allows a new entry at the link and leaves its referent untouched", async () => {
  if (process.platform === "win32") return
  await using workspace = await tmpdir()
  await using outside = await tmpdir()
  const file = path.join(workspace.path, "link")
  const original = path.join(outside.path, "original")
  await fs.writeFile(original, "untouched")
  await fs.symlink(original, file)
  const { files } = await Effect.runPromise(bindLocalPath(localFiles, file))
  await Effect.runPromise(files.remove(file))
  await Effect.runPromise(files.write(file, Buffer.from("new")))
  expect((await fs.lstat(file)).isFile()).toBe(true)
  expect(await fs.readFile(file, "utf8")).toBe("new")
  expect(await fs.readFile(original, "utf8")).toBe("untouched")
})

test("case-sensitive hard links do not count as one directory entry", async () => {
  if (process.platform !== "linux") return
  await using workspace = await tmpdir()
  const file = path.join(workspace.path, "notes")
  const other = path.join(workspace.path, "Notes")
  await fs.writeFile(file, "old")
  await fs.link(file, other)
  await expect(changeEntry(await resolveLocalPath(file), other)).rejects.toThrow("changed")
  expect((await fs.readdir(workspace.path)).sort()).toEqual(["Notes", "notes"])
})

test("a case alias cannot adopt an earlier creation modified by another writer", async () => {
  await using workspace = await tmpdir()
  const file = path.join(workspace.path, "notes")
  const destination = await resolveLocalPath(path.join(workspace.path, "Notes"))
  const { files } = await Effect.runPromise(bindLocalPath(localFiles, file))
  await Effect.runPromise(files.write(file, Buffer.from("first")))
  await fs.writeFile(file, "intervening content")
  await expect(sameLocalEntry(localBinding(files)!, destination)).rejects.toThrow("changed")
  expect(destination.file).toBeUndefined()
  expect(await fs.readFile(file, "utf8")).toBe("intervening content")
})

test("a write and removal under a non-listable parent retain traversal and link checks", async () => {
  if (process.platform === "win32" || process.getuid?.() === 0) return
  await using workspace = await tmpdir()
  await using outside = await tmpdir()
  const file = path.join(workspace.path, "new")
  await fs.symlink(outside.path, path.join(workspace.path, "alias"))
  await fs.writeFile(path.join(outside.path, "unrelated"), "unchanged")
  await fs.chmod(workspace.path, 0o300)
  try {
    const { files } = await Effect.runPromise(bindLocalPath(localFiles, file))
    await Effect.runPromise(files.write(file, Buffer.from("contents")))
    expect(await readWorkspaceFile(workspace.path, "new")).toBe("contents")
    await expect(readWorkspaceFile(workspace.path, "alias/unrelated")).rejects.toThrow("outside workspace")
    await Effect.runPromise(files.remove(file))
    await expect(fs.stat(file)).rejects.toMatchObject({ code: "ENOENT" })
    await expect(fs.readdir(workspace.path)).rejects.toMatchObject({ code: "EACCES" })
  } finally {
    await fs.chmod(workspace.path, 0o700)
  }
})
