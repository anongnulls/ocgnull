import { describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { isolatedEnv } from "./fixture/environment"
import { renderHelp } from "./fixture/help"
import { tmpdir } from "./fixture/tmpdir"

describe("debug paths command", () => {
  test("is included in troubleshooting help", async () => {
    const [debug, paths] = await Promise.all([
      renderHelp(["debug", "--help"]),
      renderHelp(["debug", "paths", "--help"]),
    ])

    expect(debug.exitCode).toBe(0)
    expect(debug.stdout).toContain("paths")
    expect(debug.stdout).toContain("Show global paths (data, config, cache, state)")
    expect(paths.exitCode).toBe(0)
    expect(paths.stdout).toContain("ocgnull debug paths [flags]")
  })

  test.each(["default", "custom"])(
    "prints isolated paths for the %s profile without starting a server",
    async (kind) => {
      await using directory = await tmpdir()
      const home = await fs.realpath(directory.path)
      const ambient = path.join(home, "ambient")
      const profile = kind === "custom" ? path.join(home, "custom profile") : path.join(home, ".ocgnull")
      const result = await cli(
        ["debug", "paths"],
        isolatedEnv(home, {
          OCGNULL_HOME: kind === "custom" ? profile : undefined,
          OCGNULL_DB: undefined,
          OCGNULL_TEST_HOME: path.join(ambient, "test"),
          OPENCODE_TEST_HOME: path.join(ambient, "legacy"),
          XDG_DATA_HOME: path.join(ambient, "data"),
          XDG_CONFIG_HOME: path.join(ambient, "config"),
          XDG_CACHE_HOME: path.join(ambient, "cache"),
          XDG_STATE_HOME: path.join(ambient, "state"),
        }),
      )
      const paths = Object.fromEntries(
        result.stdout
          .trim()
          .split("\n")
          .map((line) => line.trim().split(/\s+(.+)/, 2)),
      )

      expect({ exitCode: result.exitCode, stderr: result.stderr }).toEqual({ exitCode: 0, stderr: "" })
      expect(paths).toMatchObject({
        home: kind === "custom" ? profile : home,
        data: path.join(profile, "data"),
        config: path.join(profile, "config"),
        cache: path.join(profile, "cache"),
        state: path.join(profile, "state"),
        tmp: path.join(profile, "tmp"),
        bin: path.join(profile, "cache", "bin"),
        log: path.join(profile, "data", "log"),
        repos: path.join(profile, "data", "repos"),
      })
      expect(await fs.readdir(home)).toEqual([path.basename(profile)])
      expect(await Bun.file(path.join(profile, "state", "service-local.json")).exists()).toBe(false)
    },
  )
})

async function cli(args: string[], env: NodeJS.ProcessEnv) {
  const child = Bun.spawn([process.execPath, "run", path.join(import.meta.dir, "../src/index.ts"), ...args], {
    cwd: path.join(import.meta.dir, ".."),
    env,
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { stdout, stderr, exitCode }
}
