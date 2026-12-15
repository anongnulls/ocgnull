import { expect, test } from "bun:test"
import { ClaudeIO } from "@opencode/core/plugin/provider/claude-agent/claude/io"
import { ClaudeQueryOptions } from "@opencode/core/plugin/provider/claude-agent/claude/query-options"
import { PendingTools } from "@opencode/core/plugin/provider/claude-agent/tools/pending"
import { Global } from "@opencode/util/global"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

test("default Claude profile uses bare isolated home and strips ambient auth and dev toolchains", () => {
  const base = path.dirname(Global.Path.data)
  const expectedRoot = path.join(base, "providers", "claude")
  const env = ClaudeIO.clientEnv(
    {
      PATH: "/usr/bin:/bin",
      LANG: "C.UTF-8",
      HOME: "/fake/host/home",
      USER: "alice",
      LOGNAME: "alice",
      CLAUDE_CONFIG_DIR: "/other",
      ANTHROPIC_API_KEY: "sk-ant-sentinel",
      ANTHROPIC_AUTH_TOKEN: "tok-sentinel",
      CLAUDE_CODE_OAUTH_TOKEN: "oauth-sentinel",
      ANTHROPIC_BASE_URL: "https://ambient.invalid",
      CLAUDE_CODE_USE_BEDROCK: "1",
      AWS_PROFILE: "sentinel-aws",
      AWS_ACCESS_KEY_ID: "AKIASENTINEL",
      CLAUDE_CODE_USE_VERTEX: "1",
      GOOGLE_CLOUD_PROJECT: "sentinel-gcp",
      CLAUDE_CODE_USE_FOUNDRY: "1",
      AZURE_CLIENT_SECRET: "sentinel-azure",
      CARGO_HOME: "/fake/host/.cargo",
      RUSTUP_HOME: "/fake/host/.rustup",
      GOPATH: "/fake/host/go",
      GIT_CONFIG_GLOBAL: "/fake/host/.gitconfig",
      SSH_AUTH_SOCK: "/tmp/ssh-sentinel.sock",
      OCGNULL_GOOGLE_CLIENT_SECRET: "test-only",
    },
    { platform: "darwin" },
  )

  expect(env).toEqual({
    PATH: "/usr/bin:/bin",
    LANG: "C.UTF-8",
    USER: "alice",
    LOGNAME: "alice",
    HOME: path.join(expectedRoot, "home"),
    USERPROFILE: path.join(expectedRoot, "home"),
    XDG_CONFIG_HOME: path.join(expectedRoot, "xdg", "config"),
    XDG_DATA_HOME: path.join(expectedRoot, "xdg", "data"),
    XDG_STATE_HOME: path.join(expectedRoot, "xdg", "state"),
    XDG_CACHE_HOME: path.join(expectedRoot, "xdg", "cache"),
    TMPDIR: path.join(base, "tmp"),
    TMP: path.join(base, "tmp"),
    TEMP: path.join(base, "tmp"),
    CLAUDE_CONFIG_DIR: expectedRoot,
  })

  // On Linux, USER/LOGNAME are not forwarded either.
  const linuxEnv = ClaudeIO.clientEnv({ PATH: "/usr/bin", USER: "alice", LOGNAME: "alice" }, { platform: "linux" })
  expect(linuxEnv.USER).toBeUndefined()
  expect(linuxEnv.LOGNAME).toBeUndefined()
})

test("OCGNULL_ALLOW_AMBIENT_AUTH=1 re-enables ambient Anthropic/cloud env while preserving isolated home", async () => {
  const env = ClaudeIO.clientEnv(
    {
      OCGNULL_ALLOW_AMBIENT_AUTH: "1",
      HOME: "/fake/host/home",
      ANTHROPIC_API_KEY: "sk-ant-allowed",
      ANTHROPIC_BASE_URL: "https://example.invalid",
      CLAUDE_CODE_USE_BEDROCK: "1",
      AWS_REGION: "us-east-1",
      CARGO_HOME: "/fake/host/.cargo",
      SSH_AUTH_SOCK: "/tmp/ssh-sentinel.sock",
    },
    { platform: "linux" },
  )

  expect(env.ANTHROPIC_API_KEY).toBe("sk-ant-allowed")
  expect(env.ANTHROPIC_BASE_URL).toBe("https://example.invalid")
  expect(env.CLAUDE_CODE_USE_BEDROCK).toBe("1")
  expect(env.AWS_REGION).toBe("us-east-1")
  expect(env.HOME).toBe(path.join(path.dirname(Global.Path.data), "providers", "claude", "home"))
  expect(env.CLAUDE_CONFIG_DIR).toBe(path.join(path.dirname(Global.Path.data), "providers", "claude"))
  expect(env.CARGO_HOME).toBeUndefined()
  expect(env.SSH_AUTH_SOCK).toBeUndefined()

  const options = await ClaudeQueryOptions.session({
    executable: "claude",
    io: { ...ClaudeIO.real, env: () => env },
    directory: "/test",
    model: "sonnet",
    system: "test",
    tools: [],
    pending: PendingTools.make(),
    persist: true,
  })
  expect(options.persistSession).toBe(true)
  expect(options.settingSources).toEqual([])
  expect(options.settings).toEqual({ disableAllHooks: true })
  expect(options.skills).toEqual([])
  expect(options.strictMcpConfig).toBe(true)
})

test("migrateLegacyFolder moves legacy <OCGNULL_HOME>/claude to providers/claude once without overwriting", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ocgnull-claude-migrate-"))
  try {
    const legacy = path.join(root, "claude")
    const target = path.join(root, "providers", "claude")
    fs.mkdirSync(legacy, { recursive: true })
    fs.writeFileSync(path.join(legacy, "marker.json"), '{"migrated":true}')

    expect(ClaudeIO.migrateLegacyFolder(root)).toBe(true)
    expect(fs.existsSync(legacy)).toBe(false)
    expect(fs.readFileSync(path.join(target, "marker.json"), "utf8")).toBe('{"migrated":true}')

    // Does not overwrite an existing target in a fresh base
    const root2 = fs.mkdtempSync(path.join(os.tmpdir(), "ocgnull-claude-migrate2-"))
    try {
      fs.mkdirSync(path.join(root2, "claude"), { recursive: true })
      fs.writeFileSync(path.join(root2, "claude", "marker.json"), '{"legacy":true}')
      fs.mkdirSync(path.join(root2, "providers", "claude"), { recursive: true })
      fs.writeFileSync(path.join(root2, "providers", "claude", "marker.json"), '{"existing":true}')

      expect(ClaudeIO.migrateLegacyFolder(root2)).toBe(false)
      expect(fs.readFileSync(path.join(root2, "providers", "claude", "marker.json"), "utf8")).toBe('{"existing":true}')
    } finally {
      fs.rmSync(root2, { recursive: true, force: true })
    }

    // Default argument uses current OCGNULL_HOME dynamically instead of frozen Global.Path.data.
    const root3 = fs.mkdtempSync(path.join(os.tmpdir(), "ocgnull-claude-migrate3-"))
    const prevHome = process.env.OCGNULL_HOME
    try {
      fs.mkdirSync(path.join(root3, "claude"), { recursive: true })
      fs.writeFileSync(path.join(root3, "claude", "marker.json"), '{"dynamic":true}')
      process.env.OCGNULL_HOME = root3
      expect(ClaudeIO.migrateLegacyFolder()).toBe(true)
      expect(fs.readFileSync(path.join(root3, "providers", "claude", "marker.json"), "utf8")).toBe('{"dynamic":true}')
    } finally {
      if (prevHome === undefined) delete process.env.OCGNULL_HOME
      else process.env.OCGNULL_HOME = prevHome
      fs.rmSync(root3, { recursive: true, force: true })
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

;(process.platform === "darwin" ? test : test.skip)(
  "ClaudeIO.real.env fails closed on darwin when isolated macOS keychain cannot be provisioned",
  () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ocgnull-claude-failclosed-"))
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "ocgnull-claude-outside-"))
    const prevHome = process.env.OCGNULL_HOME
    try {
      const providerHome = path.join(tmp, "providers", "claude", "home")
      fs.mkdirSync(path.join(providerHome, "Library"), { recursive: true, mode: 0o700 })
      fs.symlinkSync(outside, path.join(providerHome, "Library", "Keychains"))
      process.env.OCGNULL_HOME = tmp
      expect(() => ClaudeIO.real.env()).toThrow("Failed to provision and unlock isolated macOS keychain")
      expect(fs.readdirSync(outside)).toEqual([])
    } finally {
      if (prevHome === undefined) delete process.env.OCGNULL_HOME
      else process.env.OCGNULL_HOME = prevHome
      fs.rmSync(tmp, { recursive: true, force: true })
      fs.rmSync(outside, { recursive: true, force: true })
    }
  },
)

;(process.platform === "darwin" ? test : test.skip)(
  "system path aliases use one Claude credential scope for status and model turns",
  async () => {
    const alias = fs.mkdtempSync("/tmp/ocgnull-profile-alias-")
    try {
      const physical = fs.realpathSync(alias)
      const expected = path.join(physical, "providers", "claude")
      for (const base of [physical, alias]) {
        const env = ClaudeIO.clientEnv({ OCGNULL_HOME: base }, { ensureDirs: true })
        expect(env.CLAUDE_CONFIG_DIR).toBe(expected)
        expect(env.HOME).toBe(path.join(base, "providers", "claude", "home"))
        const io = { ...ClaudeIO.real, env: () => env }
        const connection = { CLAUDE_CONFIG_DIR: path.join(base, "providers", "claude") }
        const input = { executable: "claude", io, connection }
        expect(ClaudeQueryOptions.base(input).env?.CLAUDE_CONFIG_DIR).toBe(expected)
        const session = await ClaudeQueryOptions.session({
          ...input, directory: base, model: "sonnet", system: "test", tools: [], pending: PendingTools.make(), persist: true,
        })
        expect(session.env?.CLAUDE_CONFIG_DIR).toBe(expected)
      }
    } finally {
      fs.rmSync(alias, { recursive: true, force: true })
    }
  },
)

test("linked profile directories cannot redirect Claude migration or child state", () => {
  for (const link of ["providers", "providers/claude", "providers/claude/home", "providers/claude/xdg", "tmp"]) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ocgnull-linked-profile-"))
    try {
      const outside = path.join(root, "outside")
      const base = path.join(root, "profile")
      const target = path.join(base, link)
      fs.mkdirSync(outside)
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.symlinkSync(outside, target, "dir")
      if (link === "providers" || link === "providers/claude") {
        fs.mkdirSync(path.join(base, "claude"))
        expect(() => ClaudeIO.migrateLegacyFolder(base)).toThrow("symlink")
        expect(fs.existsSync(path.join(base, "claude"))).toBe(true)
      }
      expect(() => ClaudeIO.clientEnv({ OCGNULL_HOME: base }, { ensureDirs: true })).toThrow("symlink")
      expect(fs.readdirSync(outside)).toEqual([])
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  }
})
