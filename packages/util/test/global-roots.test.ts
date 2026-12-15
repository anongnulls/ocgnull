import { describe, expect, test } from "bun:test"
import fs from "fs"
import os from "os"
import path from "path"
import { pathToFileURL } from "url"

const rootsModule = pathToFileURL(path.join(import.meta.dir, "../src/global-roots.ts")).href
const globalModule = pathToFileURL(path.join(import.meta.dir, "../src/global.ts")).href
const layerNodeModule = pathToFileURL(path.join(import.meta.dir, "../src/effect/layer-node.ts")).href

describe("global roots", () => {
  const directories = (root: string) => ({
    data: path.join(root, "data"),
    cache: path.join(root, "cache"),
    config: path.join(root, "config"),
    state: path.join(root, "state"),
    tmp: path.join(root, "tmp"),
    run: path.join(root, "run"),
  })

  test.each(["set", "empty"])("stores all state inside the default home when XDG overrides are %s", (mode) => {
    const home = path.join(os.tmpdir(), "ocgnull-xdg-home")
    const other = path.join(os.tmpdir(), "other")
    const xdg = (name: string) => (mode === "set" ? path.join(other, name) : "")
    expect(
      runRoots({
        OCGNULL_HOME: "",
        OCGNULL_CONFIG_DIR: "",
        OPENCODE_CONFIG_DIR: path.join(other, "config"),
        OPENCODE_TEST_HOME: other,
        XDG_DATA_HOME: xdg("data"),
        XDG_CACHE_HOME: xdg("cache"),
        XDG_CONFIG_HOME: xdg("config"),
        XDG_STATE_HOME: xdg("state"),
        ...(process.platform === "win32" ? { USERPROFILE: home } : { HOME: home }),
      }),
    ).toEqual(directories(path.join(home, ".ocgnull")))
  })

  test("normalizes relative homes and keeps configuration overrides inside the selected home", () => {
    const env = {
      OCGNULL_HOME: "isolated",
      OCGNULL_TEST_HOME: "test-home",
      OPENCODE_TEST_HOME: "other-home",
      XDG_DATA_HOME: "other-data",
      XDG_CACHE_HOME: "other-cache",
      XDG_STATE_HOME: "other-state",
      XDG_CONFIG_HOME: "other-config",
    }
    const root = path.resolve("isolated")
    expect(runRoots({ ...env, OCGNULL_CONFIG_DIR: "../isolated-other" })).toEqual(directories(root))
    expect(runRoots({ ...env, OCGNULL_CONFIG_DIR: "custom" })).toEqual({
      ...directories(root),
      config: path.join(root, "custom"),
    })
  })

  test("OCGNULL_HOME strictly ignores OPENCODE_CONFIG_DIR and OPENCODE_TEST_HOME and never creates trap dirs", () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "ocgnull-home-shield-"))
    const isolatedHome = path.join(base, "isolated")
    const trapConfig = path.join(base, "trap-config")
    const trapTestHome = path.join(base, "trap-test-home")
    try {
      const result = Bun.spawnSync({
        cmd: [
          process.execPath,
          "-e",
          [
            `import { Effect } from "effect";`,
            `const { Global } = await import(${JSON.stringify(globalModule)});`,
            `const { LayerNode } = await import(${JSON.stringify(layerNodeModule)});`,
            `const svc = await Effect.runPromise(Effect.scoped(Effect.gen(function* () { return yield* Global.Service; }).pipe(Effect.provide(LayerNode.compile(LayerNode.group([Global.node]))))));`,
            `console.log(JSON.stringify({ home: svc.home, config: svc.config, data: svc.data, resolved: Global.resolveConfigDir(Global.Path.config) }));`,
          ].join(" "),
        ],
        env: {
          ...process.env,
          OCGNULL_HOME: isolatedHome,
          OCGNULL_CONFIG_DIR: trapConfig,
          OCGNULL_TEST_HOME: trapTestHome,
          OPENCODE_CONFIG_DIR: trapConfig,
          OPENCODE_TEST_HOME: trapTestHome,
        },
        stdout: "pipe",
        stderr: "pipe",
      })
      expect(result.exitCode, result.stderr.toString()).toBe(0)
      const parsed = JSON.parse(result.stdout.toString())
      expect(parsed.home).toBe(isolatedHome)
      expect(parsed.config).toBe(path.join(isolatedHome, "config"))
      expect(parsed.data).toBe(path.join(isolatedHome, "data"))
      expect(parsed.resolved).toBe(path.join(isolatedHome, "config"))
      expect(fs.existsSync(trapConfig)).toBe(false)
      expect(fs.existsSync(trapTestHome)).toBe(false)
    } finally {
      fs.rmSync(base, { recursive: true, force: true })
    }
  })

  test("refuses host upstream ~/.config/opencode and ~/.opencode even when OCGNULL_HOME is unset", () => {
    const realHome = os.homedir()
    const envWithUpstreamConfig = {
      OCGNULL_HOME: "",
      OCGNULL_CONFIG_DIR: "",
      OCGNULL_TEST_HOME: "",
      OPENCODE_CONFIG_DIR: path.join(realHome, ".config", "opencode"),
      OPENCODE_TEST_HOME: path.join(realHome, ".opencode"),
    } as unknown as NodeJS.ProcessEnv

    const result = Bun.spawnSync({
      cmd: [
        process.execPath,
        "-e",
        `const { resolveConfigDir, resolveHome } = await import(${JSON.stringify(rootsModule)}); console.log(JSON.stringify({ config: resolveConfigDir("/fallback/config"), home: resolveHome() }))`,
      ],
      env: { ...process.env, ...envWithUpstreamConfig },
      stdout: "pipe",
      stderr: "pipe",
    })
    expect(result.exitCode, result.stderr.toString()).toBe(0)
    const parsed = JSON.parse(result.stdout.toString())
    expect(parsed.config).toBe("/fallback/config")
    expect(parsed.home).toBe(realHome)
  })
})

function runRoots(env: Record<string, string>) {
  const result = Bun.spawnSync({
    cmd: [
      process.execPath,
      "-e",
      `const { roots } = await import(${JSON.stringify(rootsModule)}); console.log(JSON.stringify(roots("opencode")))`,
    ],
    // Empty and relative XDG cache paths are intentional inputs. Keep Bun's
    // transpiler from interpreting them as a place to write inside the project.
    env: { ...process.env, ...env, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" },
    stdout: "pipe",
    stderr: "pipe",
  })

  expect(result.exitCode, result.stderr.toString()).toBe(0)
  return JSON.parse(result.stdout.toString())
}
