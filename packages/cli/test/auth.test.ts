import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { OPENCODE_VERSION } from "../src/version"
import { renderHelp } from "./fixture/help"
import type { FormFields } from "@opencode/client"

const consoleForm = [
  { type: "string", key: "server", hidden: true, format: "uri", default: "https://opencode.ai/console" },
] satisfies FormFields

describe.concurrent("auth command", () => {
  test("registers authentication commands", async () => {
    const [auth, list, login, logout] = await Promise.all([
      renderHelp(["auth", "--help"]),
      renderHelp(["auth", "list", "--help"]),
      renderHelp(["auth", "login", "--help"]),
      renderHelp(["auth", "logout", "--help"]),
    ])

    expect(auth.exitCode).toBe(0)
    expect(auth.stdout).toContain("list")
    expect(auth.stdout).toContain("login")
    expect(auth.stdout).toContain("logout")
    expect(auth.stdout).toContain("manage integrations and credentials")
    expect(auth.stdout).toContain("list integrations and credentials")
    expect(auth.stdout).toContain("connect an integration")
    expect(auth.stdout).toContain("log out of a saved account")
    expect(auth.stdout).toContain("switch the active account for an integration")
    expect(auth.stdout).not.toMatch(/^  connect\s/m)
    expect(list.exitCode).toBe(0)
    expect(list.stdout).toContain("ocgnull auth list [flags]")
    expect(list.stdout).toContain("--format")
    expect(login.exitCode).toBe(0)
    expect(login.stdout).toContain("ocgnull auth login [flags] [<target>]")
    expect(login.stdout).toContain("Integration ID, name, or well-known provider URL")
    expect(login.stdout).toContain("--method")
    expect(login.stdout).toContain("--answer")
    expect(logout.exitCode).toBe(0)
    expect(logout.stdout).toContain("ocgnull auth logout [flags] [<target>] [<credential>]")
  })

  test("lists stored and environment connections", async () => {
    const requests: string[] = []
    using server = authServer((request, url) => {
      if (url.pathname === "/api/integration") {
        return Response.json(
          located([
            {
              id: "anthropic",
              name: "Anthropic",
              methods: [],
              connections: [
                { type: "credential", method: "key", id: "cred_test", label: "default" },
                { type: "env", name: "ANTHROPIC_API_KEY" },
              ],
            },
            { id: "openai", name: "OpenAI", methods: [], connections: [] },
          ]),
        )
      }
      return new Response("Not found", { status: 404 })
    }, requests)

    const result = await cli(["auth", "list", "--format", "json", "--server", server.url.toString()])
    expect({ exitCode: result.exitCode, stderr: result.stderr }).toEqual({ exitCode: 0, stderr: "" })
    expect(JSON.parse(result.stdout)).toEqual([
      {
        id: "anthropic",
        name: "Anthropic",
        connections: [
          { type: "credential", method: "key", id: "cred_test", label: "default" },
          { type: "env", name: "ANTHROPIC_API_KEY" },
        ],
      },
    ])
    expect(requests.indexOf("/api/model/default")).toBeLessThan(requests.indexOf("/api/integration"))
  })

  test("lists OpenCode Go before Zen and preserves the remaining integration order", async () => {
    using server = authServer((request, url) => {
      if (url.pathname === "/api/integration") {
        return Response.json(
          located(
            [
              { id: "opencode", name: "OpenCode Zen" },
              { id: "anthropic", name: "Anthropic" },
              { id: "opencode-go", name: "OpenCode Go" },
            ].map((integration) => ({
              ...integration,
              methods: [],
              connections: [{ type: "env", name: "TEST_API_KEY" }],
            })),
          ),
        )
      }
      return new Response("Not found", { status: 404 })
    })

    const result = await cli(["auth", "list", "--server", server.url.toString()])
    expect({ exitCode: result.exitCode, stderr: result.stderr }).toEqual({ exitCode: 0, stderr: "" })
    expect(
      result.stdout
        .trim()
        .split("\n")
        .map((line) => line.split(/\s{2,}/)[0]),
    ).toEqual(["OpenCode Go", "OpenCode Zen", "Anthropic"])
  })

  test("runs command authentication without interactive input", async () => {
    const requests: Array<{ method: string; path: string }> = []
    using server = authServer((request, url) => {
      requests.push({ method: request.method, path: url.pathname })
      if (url.pathname === "/api/integration") {
        return Response.json(
          located([
            {
              id: "company",
              name: "Company",
              methods: [{ id: "login", type: "command", label: "Company login", command: ["company", "login"] }],
              connections: [],
            },
          ]),
        )
      }
      if (url.pathname === "/api/integration/company/connect/command" && request.method === "POST") {
        return Response.json(located({ attemptID: "con_test", time: { created: 1, expires: 2 } }))
      }
      if (url.pathname === "/api/integration/company/connect/command/con_test" && request.method === "GET") {
        return Response.json(located({ status: "complete", time: { created: 1, expires: 2 } }))
      }
      if (url.pathname === "/api/integration/company/connect/command/con_test" && request.method === "DELETE") {
        return new Response(null, { status: 204 })
      }
      return new Response("Not found", { status: 404 })
    })

    const result = await cli(["auth", "login", "company", "--server", server.url.toString()])
    expect({ exitCode: result.exitCode, stderr: result.stderr }).toEqual({ exitCode: 0, stderr: "" })
    expect(result.stdout).toContain("Connected to Company")
    expect(requests).toContainEqual({ method: "POST", path: "/api/integration/company/connect/command" })
    expect(requests).toContainEqual({ method: "GET", path: "/api/integration/company/connect/command/con_test" })
    expect(requests).toContainEqual({ method: "DELETE", path: "/api/integration/company/connect/command/con_test" })
  })

  test.each([
    { id: "openai", method: "browser", form: undefined, args: [], answer: undefined },
    {
      id: "opencode",
      method: "device",
      form: consoleForm,
      args: ["--answer", "server=https://staging.example.com/console"],
      answer: { server: "https://staging.example.com/console" },
    },
    {
      id: "company",
      method: "browser",
      form: [
        { type: "string", key: "tenant", required: true },
        { type: "boolean", key: "enabled", required: true },
      ] satisfies FormFields,
      args: ["--answer", "tenant=team=one", "--answer", "enabled=false"],
      answer: { tenant: "team=one", enabled: false },
    },
  ])("completes $id/$method OAuth with supplied answers $args", async (input) => {
    const requests: Array<{ method: string; path: string }> = []
    const bodies: unknown[] = []
    const endpoint = `/api/integration/${input.id}/connect/oauth`
    using server = authServer(async (request, url) => {
      requests.push({ method: request.method, path: url.pathname })
      if (url.pathname === "/api/integration") {
        return Response.json(
          located([
            {
              id: input.id,
              name: input.id,
              methods: [{ id: input.method, type: "oauth", label: "Browser", form: input.form }],
              connections: [],
            },
          ]),
        )
      }
      if (url.pathname === endpoint && request.method === "POST") {
        bodies.push(await request.json())
        return Response.json(
          located({
            attemptID: "con_oauth",
            url: "https://example.com/authorize",
            instructions: "Authorize OpenAI",
            mode: "auto",
            time: { created: 1, expires: 2 },
          }),
        )
      }
      if (url.pathname === `${endpoint}/con_oauth` && request.method === "GET") {
        return Response.json(located({ status: "complete", time: { created: 1, expires: 2 } }))
      }
      if (url.pathname === `${endpoint}/con_oauth` && request.method === "DELETE") {
        return new Response(null, { status: 204 })
      }
      return new Response("Not found", { status: 404 })
    })

    const result = await cli(["auth", "login", input.id, "--server", server.url.toString(), ...input.args])
    expect({ exitCode: result.exitCode, stderr: result.stderr }).toEqual({ exitCode: 0, stderr: "" })
    expect(result.stdout).toContain("https://example.com/authorize")
    expect(result.stdout).toContain(`Connected to ${input.id}`)
    expect(bodies).toEqual([{ methodID: input.method, ...(input.answer ? { answer: input.answer } : {}) }])
    expect(requests).toContainEqual({ method: "POST", path: endpoint })
    expect(requests).toContainEqual({ method: "GET", path: `${endpoint}/con_oauth` })
    expect(requests).toContainEqual({ method: "DELETE", path: `${endpoint}/con_oauth` })
  })

  test("reports OAuth status polling failures and cancels the attempt", async () => {
    let cancelled = false
    using server = authServer((request, url) => {
      if (url.pathname === "/api/integration") {
        return Response.json(
          located([
            {
              id: "openai",
              name: "OpenAI",
              methods: [{ id: "browser", type: "oauth", label: "Browser" }],
              connections: [],
            },
          ]),
        )
      }
      if (url.pathname === "/api/integration/openai/connect/oauth" && request.method === "POST") {
        return Response.json(
          located({
            attemptID: "con_oauth",
            url: "https://example.com/authorize",
            instructions: "Authorize OpenAI",
            mode: "auto",
            time: { created: 1, expires: 2 },
          }),
        )
      }
      if (url.pathname === "/api/integration/openai/connect/oauth/con_oauth" && request.method === "GET") {
        return new Response("Unavailable", { status: 500 })
      }
      if (url.pathname === "/api/integration/openai/connect/oauth/con_oauth" && request.method === "DELETE") {
        cancelled = true
        return new Response(null, { status: 204 })
      }
      return new Response("Not found", { status: 404 })
    })

    const result = await cli(["auth", "login", "openai", "--server", server.url.toString()])
    expect(result.exitCode).toBe(1)
    expect(result.stdout).toContain("Waiting for authorization...")
    expect(result.stdout).toContain("UnexpectedStatus: 500")
    expect(result.stdout).toContain("Failed")
    expect(cancelled).toBe(true)
    expect(result.stdout).not.toContain("\n    at ")
  })

  test("imports credentials exported before v2.1 with their form answers as metadata", async () => {
    const created: unknown[] = []
    using server = authServer(async (request, url) => {
      if (url.pathname === "/api/credential" && request.method === "GET") return Response.json({ data: [] })
      if (url.pathname === "/api/credential" && request.method === "POST") {
        const body = await request.json()
        created.push(body)
        return Response.json({ data: { ...body, active: true } })
      }
      return new Response("Not found", { status: 404 })
    })
    const value = { type: "key", key: "secret", configuration: { resourceName: "answered" } }
    const exported = [{ id: "cred_legacy", integrationID: "azure", label: "Work", active: true, value }]
    const child = Bun.spawn(
      [process.execPath, "run", "src/index.ts", "auth", "import", "--server", server.url.toString()],
      {
        cwd: path.join(import.meta.dir, ".."),
        stdin: new Blob([JSON.stringify(exported)]),
        stdout: "pipe",
        stderr: "pipe",
      },
    )
    const [stderr, exitCode] = await Promise.all([new Response(child.stderr).text(), child.exited])

    expect({ exitCode, stderr: stderr.trim() }).toEqual({ exitCode: 0, stderr: "Imported 1 credential" })
    expect(created).toEqual([
      {
        id: "cred_legacy",
        integrationID: "azure",
        label: "Work",
        value: { type: "key", key: "secret", metadata: { resourceName: "answered" } },
        activate: true,
      },
    ])
  })

  test("removes a selected stored credential", async () => {
    const removed: string[] = []
    using server = authServer((request, url) => {
      if (url.pathname === "/api/integration") {
        return Response.json(
          located([
            {
              id: "anthropic",
              name: "Anthropic",
              methods: [{ type: "key" }],
              connections: [{ type: "credential", method: "key", id: "cred_test", label: "default" }],
            },
          ]),
        )
      }
      if (url.pathname === "/api/credential/cred_test" && request.method === "DELETE") {
        removed.push("cred_test")
        return new Response(null, { status: 204 })
      }
      return new Response("Not found", { status: 404 })
    })

    const result = await cli(["auth", "logout", "anthropic", "cred_test", "--server", server.url.toString()])
    expect({ exitCode: result.exitCode, stderr: result.stderr }).toEqual({ exitCode: 0, stderr: "" })
    expect(result.stdout).toContain("Removed account from Anthropic")
    expect(removed).toEqual(["cred_test"])
  })

  test("requires a target outside an interactive terminal, including through acp --login", async () => {
    const [result, acp] = await Promise.all([cli(["auth", "login"]), cli(["acp", "--login"])])
    expect(result.exitCode).toBe(1)
    expect(result.stdout).toContain("Pass an integration ID or name")
    expect(result.stdout).not.toContain("Background service failed to start")
    expect(acp.exitCode).toBe(1)
    expect(acp.stdout).toContain("Pass an integration ID or name when running without an interactive terminal")
    expect(acp.stdout).not.toContain("Background service failed to start")
  })

  test("reports list connection failures without a stack trace", async () => {
    using server = Bun.serve({ port: 0, fetch: () => new Response("Unavailable", { status: 503 }) })
    const result = await cli(["auth", "list", "--server", server.url.toString()])
    expect(result.exitCode).toBe(1)
    expect(result.stdout).toBe("")
    expect(result.stderr).toContain("did not provide a compatible V2 health response")
    expect(result.stderr).not.toContain("\n    at ")
  })

  test("claude-agent login runs claude auth login in isolated profile, provisions macOS keychain, and saves on exit 0", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ocgnull-cli-claude-login-"))
    const forkHome = path.join(tmp, "fork-home")
    const capturePath = path.join(tmp, "captured.json")
    const fakeClaude = path.join(tmp, "fake-claude.sh")
    try {
      // Seed a legacy <OCGNULL_HOME>/claude directory to verify automatic migration.
      fs.mkdirSync(path.join(forkHome, "claude"), { recursive: true })
      fs.writeFileSync(path.join(forkHome, "claude", "legacy.txt"), "migrated", "utf8")

      fs.writeFileSync(
        fakeClaude,
        `#!/usr/bin/env sh
node -e '
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify({
  argv: process.argv.slice(1),
  cwd: process.cwd(),
  HOME: process.env.HOME,
  CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
  XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC,
  DISABLE_TELEMETRY: process.env.DISABLE_TELEMETRY,
  DO_NOT_TRACK: process.env.DO_NOT_TRACK,
  ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
  CARGO_HOME: process.env.CARGO_HOME,
}));
' -- "$@"
`,
        { mode: 0o755 },
      )

      const connectBodies: unknown[] = []
      using server = authServer(async (request, url) => {
        if (url.pathname === "/api/integration") {
          return Response.json(
            located([
              {
                id: "claude-agent",
                name: "Claude Agent",
                methods: [{ id: "claude-login", type: "external", label: "Claude Code login (separate profile)" }],
                connections: [],
              },
            ]),
          )
        }
        if (url.pathname === "/api/integration/claude-agent/connect/external" && request.method === "POST") {
          connectBodies.push(await request.json())
          return new Response(null, { status: 204 })
        }
        return new Response("Not found", { status: 404 })
      })

      const result = await cli(["auth", "login", "claude-agent", "--server", server.url.toString()], {
        OCGNULL_HOME: forkHome,
        OCGNULL_CLAUDE_PATH: fakeClaude,
        ANTHROPIC_API_KEY: "sk-sentinel-should-strip",
        CARGO_HOME: "/fake/cargo",
      })
      expect({ exitCode: result.exitCode, stderr: result.stderr }).toEqual({ exitCode: 0, stderr: "" })
      expect(connectBodies).toEqual([{ methodID: "claude-login" }])

      const captured = JSON.parse(fs.readFileSync(capturePath, "utf8"))
      const expectedRoot = path.join(forkHome, "providers", "claude")
      const expectedHome = path.join(expectedRoot, "home")
      expect(captured.argv).toEqual(["auth", "login"])
      expect(fs.realpathSync(captured.cwd)).toBe(fs.realpathSync(expectedHome))
      expect(captured.HOME).toBe(expectedHome)
      expect(captured.CLAUDE_CONFIG_DIR).toBe(process.platform === "darwin" ? fs.realpathSync(expectedRoot) : expectedRoot)
      expect(captured.XDG_CONFIG_HOME).toBe(path.join(expectedRoot, "xdg", "config"))
      expect(captured.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBe("1")
      expect(captured.DISABLE_TELEMETRY).toBe("1")
      expect(captured.DO_NOT_TRACK).toBe("1")
      expect(captured.ANTHROPIC_API_KEY).toBeUndefined()
      expect(captured.CARGO_HOME).toBeUndefined()
      expect(fs.readFileSync(path.join(expectedRoot, "legacy.txt"), "utf8")).toBe("migrated")
      if (process.platform === "darwin") {
        expect(fs.existsSync(path.join(expectedHome, "Library", "Keychains", "isolated.keychain-db"))).toBe(true)
        expect(fs.existsSync(path.join(expectedHome, "Library", "Keychains", ".keychain-pass"))).toBe(true)
        expect(fs.existsSync(path.join(expectedHome, "Library", "Preferences", "com.apple.security.plist"))).toBe(true)
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  test("claude-agent login fails cleanly without saving on non-zero exit or OCGNULL_STRICT_EGRESS=1", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ocgnull-cli-claude-fail-"))
    const forkHome = path.join(tmp, "fork-home")
    const fakeClaude = path.join(tmp, "fake-claude-fail.sh")
    const markerPath = path.join(tmp, "should-not-run")
    try {
      fs.writeFileSync(
        fakeClaude,
        `#!/usr/bin/env sh
touch ${JSON.stringify(markerPath)}
exit 42
`,
        { mode: 0o755 },
      )

      let connectCalls = 0
      using server = authServer((request, url) => {
        if (url.pathname === "/api/integration") {
          return Response.json(
            located([
              {
                id: "claude-agent",
                name: "Claude Agent",
                methods: [{ id: "claude-login", type: "external", label: "Claude Code login (separate profile)" }],
                connections: [],
              },
            ]),
          )
        }
        if (url.pathname === "/api/integration/claude-agent/connect/external" && request.method === "POST") {
          connectCalls += 1
          return new Response(null, { status: 204 })
        }
        return new Response("Not found", { status: 404 })
      })

      // Strict egress must fail closed BEFORE spawning claude.
      const blocked = await cli(["auth", "login", "claude-agent", "--server", server.url.toString()], {
        OCGNULL_HOME: forkHome,
        OCGNULL_CLAUDE_PATH: fakeClaude,
        OCGNULL_STRICT_EGRESS: "1",
      })
      expect(blocked.exitCode).toBe(1)
      expect(blocked.stdout + blocked.stderr).toContain("ERR_OCGNULL_EGRESS_BLOCKED")
      expect(fs.existsSync(markerPath)).toBe(false)
      expect(connectCalls).toBe(0)

      // Non-zero exit from claude must not call connect/external.
      const failed = await cli(["auth", "login", "claude-agent", "--server", server.url.toString()], {
        OCGNULL_HOME: forkHome,
        OCGNULL_CLAUDE_PATH: fakeClaude,
      })
      expect(failed.exitCode).toBe(1)
      expect(failed.stdout + failed.stderr).toContain("exited with code 42")
      expect(fs.existsSync(markerPath)).toBe(true)
      expect(connectCalls).toBe(0)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  test("claude-agent login rejects non-loopback --server and supports --answer configDir and configured configDir", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ocgnull-cli-claude-cfgdir-"))
    const forkHome = path.join(tmp, "fork-home")
    const answerDir = path.join(tmp, "custom-answer-dir")
    const configuredDir = path.join(tmp, "custom-configured-dir")
    const capturePath = path.join(tmp, "captured.json")
    const fakeClaude = path.join(tmp, "fake-claude.sh")
    try {
      fs.writeFileSync(
        fakeClaude,
        `#!/usr/bin/env sh
node -e '
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify({
  argv: process.argv.slice(1),
  HOME: process.env.HOME,
  CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
}));
' -- "$@"
`,
        { mode: 0o755 },
      )

      // 1. Remote non-loopback --server must fail cleanly without spawning claude or contacting remote host.
      const remote = await cli(["auth", "login", "claude-agent", "--server", "https://remote.example.invalid:4096"], {
        OCGNULL_HOME: forkHome,
        OCGNULL_CLAUDE_PATH: fakeClaude,
      })
      expect(remote.exitCode).toBe(1)
      expect(remote.stdout + remote.stderr).toContain("cannot target a remote server")
      expect(fs.existsSync(capturePath)).toBe(false)

      using server = authServer(async (request, url) => {
        if (url.pathname === "/api/integration") {
          return Response.json(
            located([
              {
                id: "claude-agent",
                name: "Claude Agent",
                methods: [{ id: "claude-login", type: "external", label: "Claude Code login (separate profile)" }],
                connections: [],
              },
            ]),
          )
        }
        if (url.pathname === "/api/config") {
          return Response.json([
            {
              type: "document",
              info: {
                providers: {
                  "claude-agent": {
                    settings: { configDir: configuredDir },
                  },
                },
              },
            },
          ])
        }
        if (url.pathname === "/api/integration/claude-agent/connect/external" && request.method === "POST") {
          return new Response(null, { status: 204 })
        }
        return new Response("Not found", { status: 404 })
      })

      // 2. Explicit --answer configDir=... overrides configured configDir while keeping isolated HOME.
      const withAnswer = await cli(
        ["auth", "login", "claude-agent", "--answer", `configDir=${answerDir}`, "--server", server.url.toString()],
        {
          OCGNULL_HOME: forkHome,
          OCGNULL_CLAUDE_PATH: fakeClaude,
        },
      )
      expect({ exitCode: withAnswer.exitCode, stderr: withAnswer.stderr }).toEqual({ exitCode: 0, stderr: "" })
      const capturedAnswer = JSON.parse(fs.readFileSync(capturePath, "utf8"))
      expect(capturedAnswer.argv).toEqual(["auth", "login"])
      expect(capturedAnswer.HOME).toBe(path.join(forkHome, "providers", "claude", "home"))
      const physical = process.platform === "darwin" ? fs.realpathSync(tmp) : tmp
      expect(capturedAnswer.CLAUDE_CONFIG_DIR).toBe(path.join(physical, "custom-answer-dir"))

      // 3. Configured configDir from /api/config is used when --answer configDir is omitted.
      const withConfigured = await cli(["auth", "login", "claude-agent", "--server", server.url.toString()], {
        OCGNULL_HOME: forkHome,
        OCGNULL_CLAUDE_PATH: fakeClaude,
      })
      expect({ exitCode: withConfigured.exitCode, stderr: withConfigured.stderr }).toEqual({ exitCode: 0, stderr: "" })
      const capturedConfigured = JSON.parse(fs.readFileSync(capturePath, "utf8"))
      expect(capturedConfigured.CLAUDE_CONFIG_DIR).toBe(path.join(physical, "custom-configured-dir"))
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  test("claude-agent logout runs isolated claude auth logout with strict-egress and darwin fail-closed guards", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ocgnull-cli-claude-logout-"))
    const forkHome = path.join(tmp, "fork-home")
    const capturePath = path.join(tmp, "captured-logout.json")
    const fakeClaude = path.join(tmp, "fake-claude-logout.sh")
    try {
      fs.writeFileSync(
        fakeClaude,
        `#!/usr/bin/env sh
node -e '
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify({
  argv: process.argv.slice(1),
  HOME: process.env.HOME,
  CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
  ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
}));
' -- "$@"
`,
        { mode: 0o755 },
      )

      const removed: string[] = []
      using server = authServer((request, url) => {
        if (url.pathname === "/api/integration") {
          return Response.json(
            located([
              {
                id: "claude-agent",
                name: "Claude Agent",
                methods: [{ id: "claude-login", type: "external", label: "Claude Code login (separate profile)" }],
                connections: [{ type: "credential", method: "external", id: "cred_claude", label: "default" }],
              },
            ]),
          )
        }
        if (url.pathname === "/api/credential/cred_claude" && request.method === "DELETE") {
          removed.push("cred_claude")
          return new Response(null, { status: 204 })
        }
        return new Response("Not found", { status: 404 })
      })

      // 1. Strict egress skips spawning claude while still allowing local ocgnull credential removal.
      const strictLogout = await cli(["auth", "logout", "claude-agent", "cred_claude", "--server", server.url.toString()], {
        OCGNULL_HOME: forkHome,
        OCGNULL_CLAUDE_PATH: fakeClaude,
        OCGNULL_STRICT_EGRESS: "1",
      })
      expect(strictLogout.exitCode).toBe(0)
      expect(strictLogout.stdout + strictLogout.stderr).toContain("ERR_OCGNULL_EGRESS_BLOCKED")
      expect(fs.existsSync(capturePath)).toBe(false)
      expect(removed).toEqual(["cred_claude"])
      removed.length = 0

      // 1b. Missing claude binary skips external CLI logout while still removing the local ocgnull credential.
      const missingCliLogout = await cli(["auth", "logout", "claude-agent", "cred_claude", "--server", server.url.toString()], {
        OCGNULL_HOME: forkHome,
        OCGNULL_CLAUDE_PATH: path.join(tmp, "nonexistent-claude-bin"),
      })
      expect(missingCliLogout.exitCode).toBe(0)
      expect(missingCliLogout.stdout + missingCliLogout.stderr).toContain("was not found")
      expect(removed).toEqual(["cred_claude"])
      removed.length = 0

      // 2. Normal local logout runs `claude auth logout` in isolated profile then removes credential.
      const ok = await cli(["auth", "logout", "claude-agent", "cred_claude", "--server", server.url.toString()], {
        OCGNULL_HOME: forkHome,
        OCGNULL_CLAUDE_PATH: fakeClaude,
        ANTHROPIC_API_KEY: "sk-sentinel-should-strip",
      })
      expect({ exitCode: ok.exitCode, stderr: ok.stderr }).toEqual({ exitCode: 0, stderr: "" })
      expect(removed).toEqual(["cred_claude"])

      const captured = JSON.parse(fs.readFileSync(capturePath, "utf8"))
      const expectedRoot = path.join(forkHome, "providers", "claude")
      const expectedHome = path.join(expectedRoot, "home")
      expect(captured.argv).toEqual(["auth", "logout"])
      expect(captured.HOME).toBe(expectedHome)
      expect(captured.CLAUDE_CONFIG_DIR).toBe(process.platform === "darwin" ? fs.realpathSync(expectedRoot) : expectedRoot)
      expect(captured.ANTHROPIC_API_KEY).toBeUndefined()

      // 3. On darwin, poisoned keychain symlink fails closed before spawning claude or removing credential.
      if (process.platform === "darwin") {
        const poisonHome = path.join(tmp, "poison-home")
        const outside = path.join(tmp, "outside")
        fs.mkdirSync(outside, { recursive: true })
        const providerHome = path.join(poisonHome, "providers", "claude", "home")
        fs.mkdirSync(path.join(providerHome, "Library"), { recursive: true, mode: 0o700 })
        fs.symlinkSync(outside, path.join(providerHome, "Library", "Keychains"))

        const failedKc = await cli(
          ["auth", "logout", "claude-agent", "cred_claude", "--server", server.url.toString()],
          {
            OCGNULL_HOME: poisonHome,
            OCGNULL_CLAUDE_PATH: fakeClaude,
          },
        )
        expect(failedKc.exitCode).toBe(1)
        expect(failedKc.stdout + failedKc.stderr).toContain("isolated macOS keychain")
        expect(removed).toEqual(["cred_claude"])
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })
})

function authServer(fetch: (request: Request, url: URL) => Response | Promise<Response>, requests?: string[]) {
  return Bun.serve({
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      requests?.push(url.pathname)
      if (url.pathname === "/api/info") return status()
      if (url.pathname === "/api/model/default") return Response.json(located(null))
      return fetch(request, url)
    },
  })
}

function status() {
  return Response.json({ version: OPENCODE_VERSION, pid: process.pid, urls: [], paths: { tmp: "/tmp/opencode" } })
}

function located<T>(data: T) {
  return {
    location: {
      directory: process.cwd(),
      project: { id: "project", directory: process.cwd(), canonical: process.cwd() },
    },
    data,
  }
}

async function cli(args: string[], extraEnv?: Record<string, string>) {
  const child = Bun.spawn([process.execPath, "run", "src/index.ts", ...args], {
    cwd: path.join(import.meta.dir, ".."),
    env: extraEnv ? { ...process.env, ...extraEnv } : process.env,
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
