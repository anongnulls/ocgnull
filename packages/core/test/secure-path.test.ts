import { expect, spyOn, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { Effect, Stream } from "effect"
import {
  bindLocalPath,
  localBinding,
  localFiles,
  localStagingPath,
  verifyLocalVersion,
  writeNewLocalStream,
} from "@opencode/core/environment/local"
import fs from "node:fs/promises"
import path from "node:path"
import {
  acceptFormatterReplacement,
  changeEntry,
  linkEntry,
  openFile,
  openParent,
  readWorkspaceFile,
  recordHardLinkMove,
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

for (const mode of ["read", "write", "append"] as const) {
  test(`a changed final alias refuses a bound ${mode} even when the approved file survives`, async () => {
    if (process.platform === "win32") return
    await using workspace = await tmpdir()
    const first = path.join(workspace.path, "first")
    const second = path.join(workspace.path, "second")
    const alias = path.join(workspace.path, "alias")
    await fs.writeFile(first, "original")
    await fs.writeFile(second, "replacement")
    await fs.symlink(first, alias)
    const target = await resolveLocalPath(alias)
    await fs.rename(alias, alias + ".old")
    for (const file of [second, first]) {
      await fs.symlink(file, alias)
      await expect(openFile(target, mode).then((handle) => handle.close())).rejects.toThrow("changed")
      await fs.unlink(alias)
    }
    expect(await fs.readFile(first, "utf8")).toBe("original")
    expect(await fs.readFile(second, "utf8")).toBe("replacement")
  })
}

test("a changed requested parent cannot authorize another hard link or create missing descendants", async () => {
  await using workspace = await tmpdir()
  const first = path.join(workspace.path, "first")
  const second = path.join(workspace.path, "second")
  const alias = path.join(workspace.path, "alias")
  await fs.mkdir(first)
  await fs.mkdir(second)
  await fs.writeFile(path.join(first, "file"), "initial")
  await fs.link(path.join(first, "file"), path.join(second, "file"))
  await fs.symlink(first, alias, "junction")
  const existing = await resolveLocalPath(path.join(alias, "file"))
  const pending = await resolveLocalPath(path.join(alias, "nested", "new"))
  await fs.rename(alias, alias + ".old")
  await fs.symlink(second, alias, "junction")
  for (const mode of ["read", "write", "append"] as const) {
    await expect(openFile(existing, mode).then((handle) => handle.close())).rejects.toThrow("changed")
  }
  await expect(openFile(pending, "write").then((handle) => handle.close())).rejects.toThrow("changed")
  await expect(changeEntry(existing)).rejects.toThrow("changed")
  expect(await fs.readdir(first)).toEqual(["file"])
  expect(await fs.readdir(second)).toEqual(["file"])
})

test("a new stream publishes complete bytes exclusively and supports missing parent directories", async () => {
  await using workspace = await tmpdir()
  const file = path.join(workspace.path, "nested", "out")
  const target = await resolveLocalPath(file)
  const chunks = Stream.make(Buffer.from("first"), Buffer.from("second"))
  const aborted = Stream.concat(chunks, Stream.fail("aborted"))
  expect(await Effect.runPromise(Effect.flip(writeNewLocalStream(file, aborted, target)))).toBe("aborted")
  expect(await fs.readdir(path.dirname(file))).toEqual([])
  await Effect.runPromise(writeNewLocalStream(file, chunks, target))
  expect(await fs.readFile(file, "utf8")).toBe("firstsecond")
  expect(await fs.readdir(path.dirname(file))).toEqual(["out"])
  expect(await Effect.runPromise(Effect.isFailure(writeNewLocalStream(file, chunks, target)))).toBe(true)
  expect(target.file?.ino).toBe((await fs.stat(file, { bigint: true })).ino)
})

test("a published stream remains saved and bound when temporary-link cleanup fails", async () => {
  // Darwin calls unlinkat directly. Other platforms expose this failure via node:fs.
  if (process.platform === "darwin") return
  await using workspace = await tmpdir()
  const file = path.join(workspace.path, "out")
  const target = await resolveLocalPath(file)
  const id = randomUUID()
  const temporary = path.join(workspace.path, `.opencode-copy-${id}.tmp`)
  const warnings: string[] = []
  let recorded: bigint | undefined
  const unlink = spyOn(fs, "unlink").mockImplementation(async () => {
    recorded = target.file?.ino
    throw Object.assign(new Error("Permission denied"), { code: "EACCES" })
  })
  try {
    await Effect.runPromise(
      writeNewLocalStream(file, Stream.make(Buffer.from("complete")), target, {
        id,
        onWarning: (message) => warnings.push(message),
      }),
    )
  } finally {
    unlink.mockRestore()
  }
  expect(recorded).toBe((await fs.stat(file, { bigint: true })).ino)
  expect(warnings).toHaveLength(1)
  expect(warnings[0]).toContain(temporary)
  expect(await fs.readFile(file, "utf8")).toBe("complete")
  expect((await fs.stat(temporary, { bigint: true })).ino).toBe(recorded!)
})

for (const leftover of [false, true]) {
  test(`publication survives a failed final stat ${leftover ? "with" : "without"} a cleanup failure`, async () => {
    // Darwin removes the temporary link with unlinkat instead of node:fs.
    if (process.platform === "darwin") return
    await using workspace = await tmpdir()
    const file = path.join(workspace.path, "out")
    const target = await resolveLocalPath(file)
    const id = randomUUID()
    const stage = localStagingPath(file, id)
    const warnings: string[] = []
    const unverified: string[] = []
    const denied = Object.assign(new Error("Permission denied"), { code: "EACCES" })
    const remove = fs.unlink
    const stat = spyOn(fs, "stat")
    const unlink = spyOn(fs, "unlink").mockImplementation(async (name) => {
      stat.mockRejectedValueOnce(denied)
      if (leftover) throw denied
      return remove(name)
    })
    try {
      await Effect.runPromise(
        writeNewLocalStream(file, Stream.make(Buffer.from("complete")), target, {
          id,
          onWarning: (message) => warnings.push(message),
          onUnverified: (message) => unverified.push(message),
        }),
      )
    } finally {
      stat.mockRestore()
      unlink.mockRestore()
    }
    expect(target.file?.ino).toBe((await fs.stat(file, { bigint: true })).ino)
    expect(await fs.readFile(file, "utf8")).toBe("complete")
    expect(unverified).toEqual([
      `Published ${file}, but could not verify it afterward. Inspect the destination before retrying.`,
    ])
    if (leftover) {
      expect(warnings[0]).toContain(stage)
      expect(await fs.readFile(stage, "utf8")).toBe("complete")
    } else {
      expect(warnings).toEqual([])
      await expect(fs.stat(stage)).rejects.toMatchObject({ code: "ENOENT" })
    }
  })
}

test("a read that refreshes the binding cannot invalidate an earlier version check", async () => {
  await using workspace = await tmpdir()
  const file = path.join(workspace.path, "out")
  await fs.writeFile(file, "initial")
  const { files } = await Effect.runPromise(bindLocalPath(localFiles, file))
  const before = localBinding(files)!.file
  await Effect.runPromise(verifyLocalVersion(files, before))
  await fs.writeFile(file, "intervening edit")
  await Effect.runPromise(files.read(file))
  expect(await Effect.runPromise(Effect.isFailure(verifyLocalVersion(files, before)))).toBe(true)
  expect(await fs.readFile(file, "utf8")).toBe("intervening edit")
})

test("a new stream stages privately and leaves a replacement at its temporary name untouched", async () => {
  await using workspace = await tmpdir()
  const file = path.join(workspace.path, "out")
  const target = await resolveLocalPath(file)
  const id = randomUUID()
  const warnings: string[] = []
  let mode = 0
  let temporary = ""
  const chunks = Stream.fromEffect(
    Effect.promise(async () => {
      const [name] = await fs.readdir(workspace.path)
      temporary = path.join(workspace.path, name!)
      mode = (await fs.stat(temporary)).mode & 0o777
      await fs.rename(temporary, temporary + ".moved")
      await fs.writeFile(temporary, "independent")
      return Buffer.from("data")
    }),
  )
  const copy = writeNewLocalStream(file, chunks, target, { id, onWarning: (message) => warnings.push(message) })
  expect(await Effect.runPromise(Effect.isFailure(copy))).toBe(true)
  expect(await fs.readFile(temporary, "utf8")).toBe("independent")
  expect(temporary).toBe(path.join(workspace.path, `.opencode-copy-${id}.tmp`))
  if (process.platform !== "win32") expect(mode & 0o077).toBe(0)
  expect(warnings[0]).toContain(temporary)
  await expect(fs.stat(file)).rejects.toMatchObject({ code: "ENOENT" })
})

test("staging identifiers cannot escape the parent or reuse a previous file", async () => {
  await using workspace = await tmpdir()
  const file = path.join(workspace.path, "out")
  const id = randomUUID()
  const temporary = localStagingPath(file, id)
  expect(() => localStagingPath(file, "../other")).toThrow("Invalid staging identifier")
  await fs.writeFile(temporary, "independent")
  const target = await resolveLocalPath(file)
  const copy = writeNewLocalStream(file, Stream.make(Buffer.from("data")), target, { id })
  expect(await Effect.runPromise(Effect.isFailure(copy))).toBe(true)
  expect(await fs.readFile(temporary, "utf8")).toBe("independent")
  await expect(fs.stat(file)).rejects.toMatchObject({ code: "ENOENT" })
})

test.skipIf(process.platform === "win32")(
  "an abrupt exit leaves a private stage even with a permissive umask",
  async () => {
    await using workspace = await tmpdir()
    const file = path.join(workspace.path, "out")
    const id = randomUUID()
    const temporary = localStagingPath(file, id)
    const script = `
    import { Effect, Stream } from "effect"
    import { writeNewLocalStream } from "./src/environment/local.ts"
    import { resolveLocalPath } from "./src/environment/secure-path.ts"
    process.umask(0)
    const file = ${JSON.stringify(file)}
    const chunks = Stream.concat(Stream.make(Buffer.from("partial")), Stream.fromEffect(Effect.sync(() => process.exit(17))))
    await Effect.runPromise(writeNewLocalStream(file, chunks, await resolveLocalPath(file), { id: ${JSON.stringify(id)} }))
  `
    const child = Bun.spawnSync([process.execPath, "-e", script], { cwd: path.join(import.meta.dir, "..") })
    expect(child.exitCode).toBe(17)
    expect((await fs.stat(temporary)).mode & 0o777).toBe(0o600)
    expect(await fs.readFile(temporary, "utf8")).toBe("partial")
    await expect(fs.stat(file)).rejects.toMatchObject({ code: "ENOENT" })
    const retry = writeNewLocalStream(file, Stream.make(Buffer.from("complete")), await resolveLocalPath(file))
    await Effect.runPromise(retry)
    expect(await fs.readFile(file, "utf8")).toBe("complete")
    expect(await fs.readFile(temporary, "utf8")).toBe("partial")
  },
)

test("a concurrent creation wins against an in-flight new output stream", async () => {
  await using workspace = await tmpdir()
  const file = path.join(workspace.path, "out")
  const target = await resolveLocalPath(file)
  const chunks = Stream.fromEffect(
    Effect.promise(async () => {
      await fs.writeFile(file, "independent", { flag: "wx" })
      return Buffer.from("new")
    }),
  )
  expect(await Effect.runPromise(Effect.isFailure(writeNewLocalStream(file, chunks, target)))).toBe(true)
  expect(await fs.readFile(file, "utf8")).toBe("independent")
  expect(await fs.readdir(workspace.path)).toEqual(["out"])
})

test("exclusive publication cannot overwrite a file created after the last check", async () => {
  await using workspace = await tmpdir()
  const file = path.join(workspace.path, "out")
  const staged = path.join(workspace.path, "staged")
  const target = await resolveLocalPath(file)
  const dir = await openParent(target, false)
  try {
    await fs.writeFile(staged, "prepared")
    await fs.writeFile(file, "independent")
    await expect(linkEntry(dir, staged, file)).rejects.toThrow()
    expect(await fs.readFile(file, "utf8")).toBe("independent")
    expect(await fs.readFile(staged, "utf8")).toBe("prepared")
  } finally {
    await dir.close()
  }
})

test("refreshing a surviving hard link refuses independent edits after unlink", async () => {
  await using workspace = await tmpdir()
  const first = path.join(workspace.path, "first")
  const second = path.join(workspace.path, "second")
  await fs.writeFile(first, "old")
  await fs.link(first, second)
  const target = await resolveLocalPath(second)
  const before = target.file
  await fs.unlink(first)
  await fs.appendFile(second, " independent")
  await expect(recordHardLinkMove(target)).rejects.toThrow("changed")
  expect(target.file).toBe(before)
  expect(await fs.readFile(second, "utf8")).toBe("old independent")
})

test("a new stream rechecks the requested parent after staging", async () => {
  await using workspace = await tmpdir()
  const first = path.join(workspace.path, "first")
  const second = path.join(workspace.path, "second")
  const alias = path.join(workspace.path, "alias")
  const file = path.join(alias, "out")
  await fs.mkdir(first)
  await fs.mkdir(second)
  await fs.symlink(first, alias, "junction")
  const target = await resolveLocalPath(file)
  const chunks = Stream.fromEffect(
    Effect.promise(async () => {
      await fs.rename(alias, alias + ".old")
      await fs.symlink(second, alias, "junction")
      return Buffer.from("new")
    }),
  )
  expect(await Effect.runPromise(Effect.isFailure(writeNewLocalStream(file, chunks, target)))).toBe(true)
  expect(await fs.readdir(first)).toEqual([])
  expect(await fs.readdir(second)).toEqual([])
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
