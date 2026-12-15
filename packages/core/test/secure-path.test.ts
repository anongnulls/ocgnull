import { expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import {
  acceptFormatterReplacement,
  changeEntry,
  openFile,
  readWorkspaceFile,
  resolveLocalPath,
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
