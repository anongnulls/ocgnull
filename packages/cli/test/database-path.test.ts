import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { previousPreviewDatabase, profileDatabase } from "@opencode/util/database-path"
import { databasePath } from "../src/database-path"

describe("profile database", () => {
  let base: string
  let data: string
  beforeEach(() => {
    base = mkdtempSync(path.join(os.tmpdir(), "ocgnull-database-"))
    data = path.join(base, "data")
    mkdirSync(data)
  })
  afterEach(() => rmSync(base, { recursive: true, force: true }))

  test("the CLI ignores an ambient database from a different application", () => {
    const saved = process.env.OCGNULL_DB
    const legacy = process.env.OPENCODE_DB
    try {
      delete process.env.OCGNULL_DB
      process.env.OPENCODE_DB = path.join(base, "elsewhere.db")
      expect(databasePath(data)).toBe(path.join(data, "ocgnull.db"))
      process.env.OCGNULL_DB = ":memory:"
      expect(databasePath(data)).toBe(":memory:")
    } finally {
      if (saved === undefined) delete process.env.OCGNULL_DB
      else process.env.OCGNULL_DB = saved
      if (legacy === undefined) delete process.env.OPENCODE_DB
      else process.env.OPENCODE_DB = legacy
    }
  })

  test("uses a single default file, with distinct development channels", () => {
    for (const channel of ["local", "latest", "dev", "beta", "next", "prod"]) {
      expect(profileDatabase(data, channel, {})).toBe(path.join(data, "ocgnull.db"))
    }
    expect(profileDatabase(data, "feature/a", {})).toBe(path.join(data, "ocgnull-feature-a.db"))
    expect(profileDatabase(data, "feature/a", { OCGNULL_DISABLE_CHANNEL_DB: "True" })).toBe(
      path.join(data, "ocgnull.db"),
    )
    expect(readdirSync(data)).toEqual([])
  })

  test("preserves previous databases in place and keeps their contents separate", () => {
    const generic = path.join(data, "opencode.db")
    const local = path.join(data, "opencode-local.db")
    const primary = path.join(data, "ocgnull.db")
    writeFileSync(generic, "generic")
    expect(profileDatabase(data, "local", {})).toBe(generic)
    writeFileSync(local, "local")
    expect(profileDatabase(data, "local", {})).toBe(local)
    expect(profileDatabase(data, "latest", {})).toBe(generic)
    writeFileSync(primary, "current")
    expect(profileDatabase(data, "local", {})).toBe(primary)
    expect(readFileSync(generic, "utf8")).toBe("generic")
    expect(readFileSync(local, "utf8")).toBe("local")
  })

  test("reopens a previous local session with its live journal", () => {
    const file = path.join(data, "opencode-local.db")
    using writer = new Database(file)
    writer.run("PRAGMA journal_mode = WAL")
    writer.run("CREATE TABLE session (title TEXT)")
    writer.run("INSERT INTO session VALUES ('First conversation')")
    using reader = new Database(profileDatabase(data, "local", {}), { readonly: true })
    expect(reader.query("SELECT title FROM session").all()).toEqual([{ title: "First conversation" }])
    expect(readdirSync(data)).not.toContain("ocgnull.db")
  })

  test("finds old and new preview files only within the selected data directory", () => {
    const preview = path.join(data, "ocgnull-next.db")
    const old = path.join(data, "opencode-next.db")
    writeFileSync(path.join(base, "opencode-next.db"), "")
    expect(previousPreviewDatabase(data)).toBe(preview)
    writeFileSync(old, "")
    expect(previousPreviewDatabase(data)).toBe(old)
    writeFileSync(preview, "")
    expect(previousPreviewDatabase(data)).toBe(preview)
  })

  test("accepts absolute and relative files inside the profile only", () => {
    const nested = path.join(data, "nested", "sessions.db")
    for (const name of ["nested/sessions.db", nested]) {
      expect(profileDatabase(data, "local", { OCGNULL_DB: name })).toBe(nested)
    }
    for (const name of [".", "../sessions.db", path.join(base, "data-other", "sessions.db")]) {
      expect(() => profileDatabase(data, "local", { OCGNULL_DB: name })).toThrow("profile data directory")
    }
  })

  test.skipIf(process.platform === "win32")("requires direct paths for the database and SQLite sidecars", () => {
    symlinkSync(base, path.join(data, "other"))
    expect(() => profileDatabase(data, "local", { OCGNULL_DB: "other/database.db" })).toThrow("symbolic links")
    symlinkSync(path.join(base, "wal"), path.join(data, "ocgnull.db-wal"))
    expect(() => profileDatabase(data, "local", {})).toThrow("symbolic links")
    expect(readdirSync(base)).toEqual(["data"])
  })
})
