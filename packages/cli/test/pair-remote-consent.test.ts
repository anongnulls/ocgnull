import { NodeFileSystem } from "@effect/platform-node"
import { Global } from "@opencode/util/global"
import { afterEach, beforeEach, expect, test } from "bun:test"
import { Effect, FileSystem, Option } from "effect"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { remoteConsent, type RemoteConsentPrompt } from "../src/commands/handlers/pair"
import { ServiceConfig } from "../src/services/service-config"
import { isLoopback, parseServerURL, serverURLs } from "../src/services/service-urls"
import { isolatedEnv } from "./fixture/environment"
import { renderHelp } from "./fixture/help"

let root = ""
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "opencode-pair-remote-consent-"))
})
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true })
  process.exitCode = 0
})

const run = <A, E>(effect: Effect.Effect<A, E, Global.Service | FileSystem.FileSystem>) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(Global.layerWith({ config: path.join(root, "config"), state: path.join(root, "state") })),
      Effect.provide(NodeFileSystem.layer),
    ),
  )

// Records whether the user was asked so tests can assert the prompt was skipped.
function terminal(input: { readonly interactive: boolean; readonly answer?: boolean | symbol }) {
  const asked: true[] = []
  const prompt: RemoteConsentPrompt = {
    interactive: () => input.interactive,
    confirm: async () => {
      asked.push(true)
      return input.answer ?? false
    },
  }
  return { prompt, asked }
}

const consent = (yes: boolean, prompt: RemoteConsentPrompt) =>
  run(ServiceConfig.read().pipe(Effect.flatMap((config) => remoteConsent(config, { yes }, prompt))))

test("first enable asks before remote access is enabled and remembers acceptance", async () => {
  const accepting = terminal({ interactive: true, answer: true })
  expect(await consent(false, accepting.prompt)).toBe(true)
  expect(accepting.asked).toHaveLength(1)
  expect(await run(ServiceConfig.read())).toEqual({ remoteAccepted: true })

  const again = terminal({ interactive: true, answer: false })
  expect(await consent(false, again.prompt)).toBe(true)
  expect(again.asked).toHaveLength(0)
})

test("declining enables nothing and asks again next time", async () => {
  const declining = terminal({ interactive: true, answer: false })
  expect(await consent(false, declining.prompt)).toBe(false)
  expect(declining.asked).toHaveLength(1)
  expect(await run(ServiceConfig.read())).toEqual({})

  const cancelling = terminal({ interactive: true, answer: Symbol("clack:cancel") })
  expect(await consent(false, cancelling.prompt)).toBe(false)
  expect(await run(ServiceConfig.read())).toEqual({})
})

test("already enabled or previously enabled remote access does not ask", async () => {
  await run(ServiceConfig.remote())
  const enabled = terminal({ interactive: false })
  expect(await consent(false, enabled.prompt)).toBe(true)
  expect(enabled.asked).toHaveLength(0)

  // Turning remote access off forgets the address but not that it was enabled.
  await run(ServiceConfig.set("remote", "false"))
  expect(await run(ServiceConfig.read())).toEqual({ remoteAccepted: true })
  const disabled = terminal({ interactive: false })
  expect(await consent(false, disabled.prompt)).toBe(true)
  expect(disabled.asked).toHaveLength(0)
})

test("without a terminal, first enable fails unless --yes accepts", async () => {
  const headless = terminal({ interactive: false })
  expect(await consent(false, headless.prompt)).toBe(false)
  expect(process.exitCode).toBe(1)
  expect(headless.asked).toHaveLength(0)
  expect(await run(ServiceConfig.read())).toEqual({})

  expect(await consent(true, headless.prompt)).toBe(true)
  expect(headless.asked).toHaveLength(0)
  expect(await run(ServiceConfig.read())).toEqual({ remoteAccepted: true })
})

test("local pairing uses the service addresses or a single explicit browser URL", async () => {
  const urls = ["http://127.0.0.1:4096", "http://[::1]:4096", "http://localhost:4096"]
  let queries = 0
  const client = {
    server: {
      info: async () => {
        queries++
        return { urls }
      },
    },
  }
  const local = await run(serverURLs(client, Option.none()))
  expect(local).toEqual(urls)
  expect(local.every((url) => isLoopback(new URL(url).hostname))).toBe(true)
  const forwarded = parseServerURL("http://localhost:8123/")
  expect(await run(serverURLs(client, Option.some(forwarded)))).toEqual(["http://localhost:8123"])
  expect(queries).toBe(1)
})

test("pair --remote refuses before consent, service startup or polling even with a saved route", async () => {
  const cli = async (args: string[]) => {
    const child = Bun.spawn([process.execPath, "run", path.join(import.meta.dir, "../src/index.ts"), ...args], {
      env: isolatedEnv(root),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    })
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    return { output: stdout + stderr, exitCode }
  }
  const disabled = "Remote access tunnels are permanently disabled in ocgnull."
  const serviceFiles = () => Array.fromAsync(new Bun.Glob("**/service*.json").scan({ cwd: root, dot: true }))
  for (const args of [
    ["pair", "--remote"],
    ["pair", "--remote", "--yes"],
  ]) {
    const pair = await cli(args)
    expect(pair.exitCode).toBe(1)
    expect(pair.output).toContain(disabled)
    expect(await serviceFiles()).toEqual([])
  }

  const config = path.join("config", ServiceConfig.filename())
  const saved = JSON.stringify({ remote: { route: "0123456789abcdef" } })
  await Bun.write(path.join(root, config), saved)
  const legacy = await cli(["pair", "--remote"])
  expect(legacy.exitCode).toBe(1)
  expect(legacy.output).toContain(disabled)
  expect(await serviceFiles()).toEqual([config])
  expect(await Bun.file(path.join(root, config)).text()).toBe(saved)
}, 30_000)

test("pair help documents the disabled remote option and the local URL override", async () => {
  const help = await renderHelp(["pair", "--help"])
  expect(help.exitCode).toBe(0)
  expect(help.stdout).toContain("--url")
  expect(help.stdout).toContain("--remote")
  expect(help.stdout).toContain("--yes")
  expect(help.stdout.replace(/\s+/g, " ")).toContain("Remote access tunnels are permanently disabled")
})
