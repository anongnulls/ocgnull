import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { BedrockAuth } from "../../ai/src/protocols/utils/bedrock-auth.js"
import { GoogleADC } from "../../ai/src/protocols/utils/google-adc.js"
import { Credential } from "@opencode/core/credential"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Bus } from "@opencode/core/bus"
import { Integration } from "@opencode/core/integration"
import { McpStdio } from "@opencode/core/mcp/stdio"
import { ClaudeIO } from "@opencode/core/plugin/provider/claude-agent/claude/io"
import { LayerNode } from "@opencode/util/effect/layer-node"
import {
  buildBareIsolatedEnv,
  isAmbientAuthAllowed,
  resolveIsolatedMacOsKeychainPaths,
  resolveMcpPaths,
  resolveProviderPaths,
  resolvePtySocketDir,
} from "@opencode/util/isolation"
import { Deferred, Effect, Exit } from "effect"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { hostEnvironmentLayer } from "./fixture/environment"

const SENTINEL_ENV_KEYS = [
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "AWS_PROFILE",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_REGION",
  "AWS_BEARER_TOKEN_BEDROCK",
  "GOOGLE_CLOUD_PROJECT",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_VERTEX_API_KEY",
  "AZURE_API_KEY",
  "AZURE_RESOURCE_NAME",
  "COPILOT_GITHUB_TOKEN",
  "GITLAB_TOKEN",
  "SNOWFLAKE_CORTEX_TOKEN",
  "AICORE_SERVICE_KEY",
  "CARGO_HOME",
  "RUSTUP_HOME",
  "GOPATH",
  "SSH_AUTH_SOCK",
  "GIT_CONFIG_GLOBAL",
  "OCGNULL_ALLOW_AMBIENT_AUTH",
  "OCGNULL_HOME",
] as const

let savedEnv: Record<string, string | undefined> = {}
let tmpRoot = ""
let fakeHostHome = ""
let forkHome = ""

function seedSentinelHostHome(homeDir: string) {
  const files: Record<string, string> = {
    ".codex/auth.json": JSON.stringify({ OPENAI_API_KEY: "sk-sentinel-codex" }),
    ".claude/.claude.json": JSON.stringify({ oauthAccount: { emailAddress: "sentinel@example.invalid" } }),
    ".claude/.credentials.json": JSON.stringify({ claudeAiOauth: { accessToken: "tok-sentinel-claude" } }),
    ".local/share/opencode/auth.json": JSON.stringify({ openai: { type: "api", key: "sk-sentinel-opencode" } }),
    ".aws/credentials": "[default]\naws_access_key_id = AKIASENTINELHOST\naws_secret_access_key = sentinel-secret\n",
    ".aws/config": "[default]\nregion = eu-west-1\n[profile sentinel]\nregion = ap-northeast-1\n",
    ".config/gcloud/application_default_credentials.json": JSON.stringify({
      type: "authorized_user",
      client_id: "sentinel-client",
      client_secret: "sentinel-secret",
      refresh_token: "sentinel-refresh",
      quota_project_id: "sentinel-gcp-project",
    }),
    ".azure/accessTokens.json": JSON.stringify([{ accessToken: "tok-sentinel-azure" }]),
  }
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(homeDir, rel)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, content, "utf8")
  }
}

beforeEach(() => {
  savedEnv = {}
  for (const key of SENTINEL_ENV_KEYS) savedEnv[key] = process.env[key]
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ocgnull-sentinel-"))
  fakeHostHome = path.join(tmpRoot, "host-home")
  forkHome = path.join(tmpRoot, "fork-home")
  fs.mkdirSync(fakeHostHome, { recursive: true })
  fs.mkdirSync(forkHome, { recursive: true })
  seedSentinelHostHome(fakeHostHome)

  delete process.env.OCGNULL_ALLOW_AMBIENT_AUTH
  process.env.OCGNULL_HOME = forkHome
  process.env.OPENAI_API_KEY = "sk-sentinel-openai"
  process.env.ANTHROPIC_API_KEY = "sk-sentinel-anthropic"
  process.env.ANTHROPIC_AUTH_TOKEN = "tok-sentinel-anthropic"
  process.env.CLAUDE_CODE_OAUTH_TOKEN = "oauth-sentinel-claude"
  process.env.ANTHROPIC_BASE_URL = "https://sentinel.invalid"
  process.env.AWS_PROFILE = "sentinel"
  process.env.AWS_ACCESS_KEY_ID = "AKIASENTINEL"
  process.env.AWS_SECRET_ACCESS_KEY = "sentinel-aws-secret"
  process.env.AWS_REGION = "eu-central-1"
  process.env.AWS_BEARER_TOKEN_BEDROCK = "bedrock-sentinel-bearer"
  process.env.GOOGLE_CLOUD_PROJECT = "sentinel-gcp-project"
  process.env.GOOGLE_APPLICATION_CREDENTIALS = path.join(
    fakeHostHome,
    ".config/gcloud/application_default_credentials.json",
  )
  process.env.GOOGLE_VERTEX_API_KEY = "vertex-sentinel-key"
  process.env.AZURE_API_KEY = "azure-sentinel-key"
  process.env.AZURE_RESOURCE_NAME = "sentinel-azure-resource"
  process.env.COPILOT_GITHUB_TOKEN = "gho_sentinel_copilot"
  process.env.GITLAB_TOKEN = "glpat-sentinel"
  process.env.SNOWFLAKE_CORTEX_TOKEN = "snowflake-sentinel"
  process.env.AICORE_SERVICE_KEY = '{"sentinel":true}'
  process.env.CARGO_HOME = path.join(fakeHostHome, ".cargo")
  process.env.RUSTUP_HOME = path.join(fakeHostHome, ".rustup")
  process.env.GOPATH = path.join(fakeHostHome, "go")
  process.env.SSH_AUTH_SOCK = path.join(tmpRoot, "ssh-agent.sock")
  process.env.GIT_CONFIG_GLOBAL = path.join(fakeHostHome, ".gitconfig")
})

afterEach(() => {
  for (const key of SENTINEL_ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
  fs.rmSync(tmpRoot, { recursive: true, force: true })
})

describe("harness-home, stdio MCP, ambient auth, and PTY socket isolation", () => {
  test("OCGNULL_ALLOW_AMBIENT_AUTH defaults to false and accepts truthy variants", () => {
    expect(isAmbientAuthAllowed({})).toBe(false)
    expect(isAmbientAuthAllowed({ OCGNULL_ALLOW_AMBIENT_AUTH: "0" })).toBe(false)
    expect(isAmbientAuthAllowed({ OCGNULL_ALLOW_AMBIENT_AUTH: "false" })).toBe(false)
    for (const val of ["1", "true", "TRUE", "yes", "Yes", "on", "ON", " true "]) {
      expect(isAmbientAuthAllowed({ OCGNULL_ALLOW_AMBIENT_AUTH: val })).toBe(true)
    }
  })

  test("claude-agent child env uses bare synthetic HOME/XDG under OCGNULL_HOME and strips all sentinels", () => {
    const env = ClaudeIO.clientEnv({ ...process.env, HOME: fakeHostHome, USER: "alice" }, { platform: "darwin" })
    const expected = resolveProviderPaths("claude", { OCGNULL_HOME: forkHome })

    expect(env.HOME).toBe(expected.home)
    expect(env.USERPROFILE).toBe(expected.home)
    expect(env.XDG_CONFIG_HOME).toBe(expected.xdgConfig)
    expect(env.XDG_DATA_HOME).toBe(expected.xdgData)
    expect(env.XDG_STATE_HOME).toBe(expected.xdgState)
    expect(env.XDG_CACHE_HOME).toBe(expected.xdgCache)
    expect(env.CLAUDE_CONFIG_DIR).toBe(expected.root)
    expect(env.USER).toBe("alice")

    for (const forbidden of [
      "OPENAI_API_KEY",
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
      "CLAUDE_CODE_OAUTH_TOKEN",
      "ANTHROPIC_BASE_URL",
      "AWS_PROFILE",
      "AWS_ACCESS_KEY_ID",
      "AWS_SECRET_ACCESS_KEY",
      "GOOGLE_CLOUD_PROJECT",
      "GOOGLE_APPLICATION_CREDENTIALS",
      "AZURE_API_KEY",
      "CARGO_HOME",
      "RUSTUP_HOME",
      "GOPATH",
      "SSH_AUTH_SOCK",
      "GIT_CONFIG_GLOBAL",
    ]) {
      expect(env[forbidden]).toBeUndefined()
    }
  })

  test("local stdio MCP spawns with extendEnv:false, bare isolated HOME/XDG, and zero leaked sentinels", async () => {
    const preview = McpStdio.buildLocalEnv("my server/1", { EXPLICIT_TOKEN: "ok-explicit" }, {
      ...process.env,
      HOME: fakeHostHome,
      USER: "alice",
    })
    const expectedPaths = resolveMcpPaths("my server/1", { OCGNULL_HOME: forkHome })
    expect(preview.HOME).toBe(expectedPaths.home)
    expect(preview.XDG_CONFIG_HOME).toBe(expectedPaths.xdgConfig)
    expect(preview.XDG_DATA_HOME).toBe(expectedPaths.xdgData)
    expect(preview.XDG_STATE_HOME).toBe(expectedPaths.xdgState)
    expect(preview.XDG_CACHE_HOME).toBe(expectedPaths.xdgCache)
    expect(preview.EXPLICIT_TOKEN).toBe("ok-explicit")
    expect(preview.USER).toBeUndefined()
    expect(preview.OPENAI_API_KEY).toBeUndefined()
    expect(preview.CARGO_HOME).toBeUndefined()
    expect(preview.SSH_AUTH_SOCK).toBeUndefined()

    // Spawn a real child process via McpStdio.make and verify its actual process.env over JSON-RPC stdout
    const captured = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const received = yield* Deferred.make<Record<string, string>>()
          const transport = yield* McpStdio.make({
            server: "sentinel-probe",
            command: process.execPath,
            args: [
              "-e",
              'process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:1,result:process.env})+"\\n")',
            ],
            cwd: tmpRoot,
            environment: { MCP_EXPLICIT_VAR: "allowed-value" },
          })
          transport.onmessage = (msg) => {
            if ("result" in msg && msg.result && typeof msg.result === "object") {
              Deferred.doneUnsafe(received, Exit.succeed(msg.result as Record<string, string>))
            }
          }
          yield* Effect.promise(() => transport.start())
          const childEnv = yield* Deferred.await(received)
          yield* Effect.promise(() => transport.close())
          return childEnv
        }).pipe(Effect.provide(hostEnvironmentLayer)),
      ),
    )

    const probePaths = resolveMcpPaths("sentinel-probe", { OCGNULL_HOME: forkHome })
    expect(captured.HOME).toBe(probePaths.home)
    expect(captured.XDG_CONFIG_HOME).toBe(probePaths.xdgConfig)
    expect(captured.XDG_DATA_HOME).toBe(probePaths.xdgData)
    expect(captured.XDG_STATE_HOME).toBe(probePaths.xdgState)
    expect(captured.XDG_CACHE_HOME).toBe(probePaths.xdgCache)
    expect(captured.MCP_EXPLICIT_VAR).toBe("allowed-value")
    expect(captured.OPENAI_API_KEY).toBeUndefined()
    expect(captured.ANTHROPIC_API_KEY).toBeUndefined()
    expect(captured.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined()
    expect(captured.AWS_ACCESS_KEY_ID).toBeUndefined()
    expect(captured.CARGO_HOME).toBeUndefined()
    expect(captured.SSH_AUTH_SOCK).toBeUndefined()
    expect(captured.GIT_CONFIG_GLOBAL).toBeUndefined()
    expect(fs.existsSync(probePaths.home)).toBe(true)
    expect(fs.existsSync(probePaths.xdgConfig)).toBe(true)
  })

  test("Bedrock and Vertex runtime cloud SDKs fail closed by default and honor OCGNULL_ALLOW_AMBIENT_AUTH=1", async () => {
    const chainErr = await Effect.runPromise(BedrockAuth.defaultChain({ region: "us-east-1" }).pipe(Effect.flip))
    expect(chainErr.reason._tag).toBe("Authentication")
    expect(chainErr.message).toContain("OCGNULL_ALLOW_AMBIENT_AUTH=1")

    const tokenDefault = await Effect.runPromise(BedrockAuth.bearerToken({}, undefined))
    expect(tokenDefault).toBeUndefined()

    const regionDefault = BedrockAuth.region({})
    expect(Effect.isEffect(regionDefault) ? await Effect.runPromise(regionDefault) : regionDefault).toBe("us-east-1")

    await expect(GoogleADC.loadClient("sentinel-gcp-project")).rejects.toThrow("OCGNULL_ALLOW_AMBIENT_AUTH=1")

    // Re-enable ambient auth and confirm Bedrock bearer token and region opt-in work
    process.env.OCGNULL_ALLOW_AMBIENT_AUTH = "1"
    const tokenAllowed = await Effect.runPromise(BedrockAuth.bearerToken({}, undefined))
    expect(tokenAllowed).toBe("bedrock-sentinel-bearer")
    const regionAllowed = BedrockAuth.region({})
    expect(Effect.isEffect(regionAllowed) ? await Effect.runPromise(regionAllowed) : regionAllowed).toBe("eu-central-1")
  })

  test("Integration.resolveConnections skips ambient env connections by default and honors OCGNULL_ALLOW_AMBIENT_AUTH=1", async () => {
    const intLayer = AppNodeBuilder.build(LayerNode.group([Integration.node, Credential.node, Bus.node]))

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const integrations = yield* Integration.Service
          yield* integrations.transform((editor) => {
            editor.method.update({
              integrationID: Integration.ID.make("openai"),
              method: { type: "env", names: ["OPENAI_API_KEY"] },
            })
            editor.method.update({
              integrationID: Integration.ID.make("github-copilot"),
              method: { type: "env", names: ["COPILOT_GITHUB_TOKEN"] },
            })
          })

          // Default: zero ambient env connections
          expect(yield* integrations.connection.active(Integration.ID.make("openai"))).toBeUndefined()
          expect(yield* integrations.connection.active(Integration.ID.make("github-copilot"))).toBeUndefined()
          expect(
            yield* integrations.connection.resolve({ type: "env", name: "OPENAI_API_KEY" }),
          ).toBeUndefined()

          // Opt-in: OCGNULL_ALLOW_AMBIENT_AUTH=1 re-enables ambient env connections
          process.env.OCGNULL_ALLOW_AMBIENT_AUTH = "1"
          const active = yield* integrations.connection.active(Integration.ID.make("openai"))
          expect(active).toEqual({ type: "env", name: "OPENAI_API_KEY" })
          const resolved = active ? yield* integrations.connection.resolve(active) : undefined
          expect(resolved).toMatchObject({ type: "key", key: "sk-sentinel-openai" })
        }).pipe(Effect.provide(intLayer)),
      ),
    )
  })

  test("resolvePtySocketDir prefers <OCGNULL_HOME>/run/pty and falls back when sun_path exceeds OS limit", () => {
    expect(
      resolvePtySocketDir({
        runDir: "/tmp/ocg/run",
        env: {},
        platform: "darwin",
        uid: 501,
      }),
    ).toBe("/tmp/ocg/run/pty")

    expect(
      resolvePtySocketDir({
        runDir: `/tmp/${"a".repeat(80)}/run`,
        env: {},
        platform: "darwin",
        uid: 501,
      }),
    ).toBeUndefined()

    expect(
      resolvePtySocketDir({
        runDir: "/tmp/ocg/run",
        env: { OPENCODE_PTY_SOCKET_DIR: "/tmp/custom-pty" },
        platform: "darwin",
        uid: 501,
      }),
    ).toBe("/tmp/custom-pty")
  })

  test("buildBareIsolatedEnv never forwards toolchain pointers even when present", () => {
    const paths = resolveProviderPaths("codex", { OCGNULL_HOME: forkHome })
    const env = buildBareIsolatedEnv({ paths, source: process.env, platform: "darwin" })
    expect(env.HOME).toBe(paths.home)
    expect(env.CARGO_HOME).toBeUndefined()
    expect(env.RUSTUP_HOME).toBeUndefined()
    expect(env.GOPATH).toBeUndefined()
    expect(env.SSH_AUTH_SOCK).toBeUndefined()
    expect(env.GIT_CONFIG_GLOBAL).toBeUndefined()
    expect(env.USER).toBeUndefined()
  })

  ;(process.platform === "darwin" ? test : test.skip)(
    "darwin Claude isolated profile provisions isolated.keychain-db under synthetic HOME without mutating host Keychain",
    () => {
      const hostDefaultBefore = spawnSync("/usr/bin/security", ["default-keychain"], { encoding: "utf8" }).stdout
      const hostListBefore = spawnSync("/usr/bin/security", ["list-keychains"], { encoding: "utf8" }).stdout

      const env = ClaudeIO.clientEnv({ ...process.env, HOME: fakeHostHome, USER: "alice" }, { ensureDirs: true })
      const canonicalHome = fs.realpathSync(env.HOME!)
      const kcPaths = resolveIsolatedMacOsKeychainPaths(canonicalHome)

      expect(fs.existsSync(kcPaths.keychainPath)).toBe(true)
      expect(fs.existsSync(kcPaths.passFilePath)).toBe(true)
      expect(fs.existsSync(kcPaths.securityPlistPath)).toBe(true)
      expect(fs.statSync(kcPaths.keychainPath).mode & 0o777).toBe(0o600)
      expect(fs.statSync(kcPaths.passFilePath).mode & 0o777).toBe(0o600)
      expect(fs.statSync(kcPaths.securityPlistPath).mode & 0o777).toBe(0o600)

      const defaultKc = spawnSync("/usr/bin/security", ["default-keychain"], {
        encoding: "utf8",
        env: { PATH: "/usr/bin:/bin", HOME: canonicalHome },
      })
      expect(defaultKc.status).toBe(0)
      expect(defaultKc.stdout).toContain(kcPaths.keychainPath)

      const hostDefaultAfter = spawnSync("/usr/bin/security", ["default-keychain"], { encoding: "utf8" }).stdout
      const hostListAfter = spawnSync("/usr/bin/security", ["list-keychains"], { encoding: "utf8" }).stdout
      expect(hostDefaultAfter).toBe(hostDefaultBefore)
      expect(hostListAfter).toBe(hostListBefore)
    },
  )
})
