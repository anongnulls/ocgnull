import { expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Env } from "../src/env"

test("session environment omits server credentials", () => {
  const previousOcgnullPassword = process.env.OCGNULL_PASSWORD
  const previousOcgnullLegacyPassword = process.env.OCGNULL_SERVER_PASSWORD
  const previousPassword = process.env.OPENCODE_PASSWORD
  const previousLegacyPassword = process.env.OPENCODE_SERVER_PASSWORD
  const previousValue = process.env.OPENCODE_SESSION_ENV_TEST
  process.env.OCGNULL_PASSWORD = "ocgnull-password"
  process.env.OCGNULL_SERVER_PASSWORD = "ocgnull-legacy"
  process.env.OPENCODE_PASSWORD = "password"
  process.env.OPENCODE_SERVER_PASSWORD = "legacy"
  process.env.OPENCODE_SESSION_ENV_TEST = "included"

  const environment = Env.session()

  if (previousOcgnullPassword === undefined) delete process.env.OCGNULL_PASSWORD
  else process.env.OCGNULL_PASSWORD = previousOcgnullPassword
  if (previousOcgnullLegacyPassword === undefined) delete process.env.OCGNULL_SERVER_PASSWORD
  else process.env.OCGNULL_SERVER_PASSWORD = previousOcgnullLegacyPassword
  if (previousPassword === undefined) delete process.env.OPENCODE_PASSWORD
  else process.env.OPENCODE_PASSWORD = previousPassword
  if (previousLegacyPassword === undefined) delete process.env.OPENCODE_SERVER_PASSWORD
  else process.env.OPENCODE_SERVER_PASSWORD = previousLegacyPassword
  if (previousValue === undefined) delete process.env.OPENCODE_SESSION_ENV_TEST
  else process.env.OPENCODE_SESSION_ENV_TEST = previousValue

  expect(environment.OCGNULL_PASSWORD).toBeUndefined()
  expect(environment.OCGNULL_SERVER_PASSWORD).toBeUndefined()
  expect(environment.OPENCODE_PASSWORD).toBeUndefined()
  expect(environment.OPENCODE_SERVER_PASSWORD).toBeUndefined()
  expect(environment.OPENCODE_SESSION_ENV_TEST).toBe("included")
})

test("OCGNULL_HOME isolates ServerProcess from OPENCODE_CONFIG_DIR and never creates trap directories", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "ocgnull-serve-shield-"))
  const isolated = path.join(base, "isolated")
  const trap = path.join(base, "trap-config")
  try {
    const child = Bun.spawnSync({
      cmd: [
        process.execPath,
        "-e",
        [
          `import { Effect } from "effect";`,
          `import { ServerProcess } from ${JSON.stringify(path.resolve(import.meta.dir, "../src/server-process.ts"))};`,
          `import { Global } from "@opencode/util/global";`,
          `console.log(JSON.stringify({ resolved: Global.resolveConfigDir(Global.Path.config), pathConfig: Global.Path.config }));`,
          `await Effect.runPromise(Effect.scoped(ServerProcess.run({ mode: "default", hostname: "127.0.0.1", port: 0 }).pipe(Effect.timeout("500 millis"), Effect.ignore)));`,
        ].join(" "),
      ],
      env: {
        ...process.env,
        OCGNULL_HOME: isolated,
        OCGNULL_CONFIG_DIR: "",
        OCGNULL_TEST_HOME: "",
        OPENCODE_CONFIG_DIR: trap,
        OPENCODE_TEST_HOME: path.join(base, "trap-home"),
        OCGNULL_PASSWORD: "test-password",
      },
      stdout: "pipe",
      stderr: "pipe",
    })
    expect(child.exitCode, child.stderr.toString()).toBe(0)
    expect(fs.existsSync(trap)).toBe(false)
    expect(fs.existsSync(path.join(base, "trap-home"))).toBe(false)
    expect(child.stdout.toString()).toContain(path.join(isolated, "config"))
  } finally {
    fs.rmSync(base, { recursive: true, force: true })
  }
})
