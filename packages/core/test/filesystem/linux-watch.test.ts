import { describe, expect, test } from "bun:test"
import { watch } from "node:fs"
import { mkdir, rm, symlink, writeFile } from "node:fs/promises"
import path from "node:path"
import { watchLinux } from "@opencode/core/filesystem/linux-watch"
import type { Update } from "@opencode/core/filesystem/watcher"
import { tmpdir } from "../fixture/tmpdir"

const linux = process.platform === "linux" ? describe : describe.skip
function exhausted(): never {
  throw Object.assign(new Error("inotify unavailable"), { code: "EMFILE" })
}

async function until(predicate: () => boolean) {
  const end = Date.now() + 4000
  while (!predicate() && Date.now() < end) await Bun.sleep(20)
  expect(predicate()).toBe(true)
}

linux("Linux file notifications", () => {
  for (const mode of ["normal", "exhausted"]) {
    test(`tracks nested changes and excludes ignored trees when ${mode}`, async () => {
      await using tmp = await tmpdir()
      const directory = path.join(tmp.path, "root")
      const nested = path.join(directory, "nested")
      const outside = path.join(tmp.path, "outside")
      await mkdir(nested, { recursive: true })
      await mkdir(outside)
      await symlink(outside, path.join(directory, "link"))
      await mkdir(path.join(nested, "node_modules"))
      const file = path.join(nested, "a.txt")
      const updates: Update[] = []
      const errors: unknown[] = []
      const sub = await watchLinux(
        {
          directory,
          ignore: ["**/node_modules/**"],
          publish: (u) => updates.push(u),
          onError: (e) => errors.push(e),
        },
        mode === "exhausted" ? exhausted : watch,
      )
      try {
        await writeFile(path.join(nested, "node_modules", "ignored"), "hidden")
        await writeFile(path.join(outside, "unrelated"), "hidden")
        await writeFile(file, "created")
        await until(() => updates.some((u) => u.path === file && u.type === "create"))
        // Separate the writes so they are not coalesced into a single OS event.
        await Bun.sleep(50)
        const index = updates.length
        await writeFile(file, "changed content")
        await until(() => updates.slice(index).some((u) => u.path === file && u.type === "update"))
        await rm(file)
        await until(() => updates.some((u) => u.path === file && u.type === "delete"))
        expect(updates.some((u) => u.path.includes("node_modules") || u.path.endsWith("unrelated"))).toBe(false)
        expect(errors).toEqual([])
      } finally {
        await sub.unsubscribe()
      }
    }, 16000)
  }

  test("recovers a named watch after exhaustion and releases it on close", async () => {
    await using tmp = await tmpdir()
    const updates: Update[] = []
    let attempts = 0
    const file = path.join(tmp.path, "settings.json")
    const sub = await watchLinux(
      {
        directory: tmp.path,
        names: new Set(["settings.json"]),
        ignore: [],
        publish: (u) => updates.push(u),
        onError: (e) => {
          throw e
        },
      },
      (directory, options, callback) => {
        if (++attempts === 1) exhausted()
        return watch(directory, options, callback)
      },
    )
    try {
      await writeFile(path.join(tmp.path, "other"), "ignored")
      await writeFile(file, "{}")
      await until(() => updates.length > 0)
      expect(updates.every((u) => u.path === file && u.type === "update")).toBe(true)
      expect(attempts).toBeGreaterThan(1)
    } finally {
      await sub.unsubscribe()
    }
    const index = updates.length
    await writeFile(file, "updated after close")
    await Bun.sleep(1100)
    expect(updates.length).toBe(index)
  }, 8000)

  test("does not hide other errors", async () => {
    const error = Object.assign(new Error("not allowed"), { code: "EACCES" })
    await expect(
      watchLinux(
        {
          directory: ".",
          ignore: [],
          publish: () => {},
          onError: () => {},
        },
        () => {
          throw error
        },
      ),
    ).rejects.toBe(error)
  })

  test("cancelled subscriptions stop retrying while the quota is exhausted", async () => {
    await using tmp = await tmpdir()
    const signal = new AbortController()
    let attempts = 0
    const updates: Update[] = []
    const sub = await watchLinux(
      {
        directory: tmp.path,
        ignore: [],
        signal: signal.signal,
        publish: (u) => updates.push(u),
        onError: (e) => {
          throw e
        },
      },
      () => {
        attempts++
        return exhausted()
      },
    )
    signal.abort()
    await writeFile(path.join(tmp.path, "after"), "done")
    await Bun.sleep(1100)
    expect(attempts).toBe(1)
    expect(updates).toEqual([])
    await sub.unsubscribe()
  })
})
