import { intro, log, outro, select, spinner, text } from "@clack/prompts"
import { Effect, Option } from "effect"
import type { FormAnswer, IntegrationInfo, OpenCodeClient } from "@opencode/client"
import { storageRoot } from "@opencode/util/global-roots"
import {
  buildBareIsolatedEnv,
  ensureIsolatedMacOsKeychainSync,
  resolveProviderPaths,
} from "@opencode/util/isolation"
import { EgressBlockedError, isLoopbackHost, isStrictEgressEnabled } from "@opencode/util/security/egress-firewall"
import { spawn } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Commands, Server } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { selectIntegration, type IntegrationChoice } from "../../../ui/integration-picker"
import { handlePromptErrors, openUrl, prompt, requireInteractive } from "../../../ui/prompt"
import { errorMessage } from "../../../util/error"
import { answerForm, secret } from "./form"
import {
  createClient,
  connectMethods,
  loadIntegrations,
  location,
  request,
  resolveIntegration,
  resolveMethod,
  type ConnectMethod,
} from "./shared"

const integrationPriority = new Map([
  ["opencode-go", 0],
  ["opencode", 1],
  ["google-ai-plan", 2],
  ["openai", 3],
  ["anthropic", 4],
  ["claude-agent", 5],
  ["github-copilot", 6],
  ["google", 7],
])

export default Runtime.handler(
  Commands.commands.auth.commands.login,
  Effect.fn("cli.auth.login")((input) =>
    login({
      target: Option.getOrUndefined(input.target),
      method: Option.getOrUndefined(input.method),
      answer: input.answer,
    }).pipe(handlePromptErrors),
  ),
)

const login = Effect.fn("cli.auth.login.run")(function* (input: {
  target?: string
  method?: string
  answer?: ReadonlyArray<string>
}) {
  if (!input.target)
    yield* requireInteractive("Pass an integration ID or name when running without an interactive terminal")
  if (input.target?.trim().toLowerCase() === "claude-agent") {
    const server = yield* resolveLocalServerStatus()
    if (!server.local) {
      return yield* Effect.fail(remoteClaudeServerError("login", server.url))
    }
  }
  intro("Connect an integration")
  const client = yield* createClient()
  const integration = yield* findIntegration(client, input.target)
  const methods = connectMethods(integration)
  if (methods.length === 0) yield* Effect.fail(new Error(`${integration.name} has no interactive login methods`))
  const method = yield* chooseMethod(methods, input.method)
  let claudeConfigDir: string | undefined
  let remainingAnswers = input.answer
  if (
    integration.id === "claude-agent" &&
    method.type === "external" &&
    method.id === "claude-login" &&
    input.answer &&
    input.answer.length > 0
  ) {
    const rest: string[] = []
    for (const item of input.answer) {
      const separator = item.indexOf("=")
      if (separator >= 1 && item.slice(0, separator) === "configDir") {
        claudeConfigDir = yield* Effect.try({
          try: () => resolveClaudeConfigDir(item.slice(separator + 1)),
          catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
        })
        continue
      }
      rest.push(item)
    }
    remainingAnswers = rest
  }
  const answer = yield* answerForm(method.type === "command" ? undefined : method.form, remainingAnswers)
  yield* authenticate(client, integration, method, answer, claudeConfigDir)
  outro("Done")
})

const findIntegration = Effect.fn("cli.auth.login.integration")(function* (client: OpenCodeClient, target?: string) {
  if (target && URL.canParse(target)) {
    const protocol = new URL(target).protocol
    if (protocol === "http:" || protocol === "https:") {
      const progress = spinner()
      progress.start("Discovering authentication provider...")
      yield* request((signal) => client.experimental.integration.wellknown.add({ url: target, location }, { signal })).pipe(
        Effect.tap(() => Effect.sync(() => progress.stop("Authentication provider discovered"))),
        Effect.tapCause(() => Effect.sync(() => progress.stop("Discovery failed", 1))),
      )
    }
  }
  const integrations = yield* loadIntegrations(client)
  if (target) return yield* resolveIntegration(integrations, target)
  const choices = loginChoices(integrations)
  if (choices.length === 0) return yield* Effect.fail(new Error("No authentication integrations are available"))
  const id = yield* prompt<string>(() => selectIntegration(choices))
  return yield* resolveIntegration(integrations, id)
})

// OpenCode Go connects through OpenCode, so it's only offered to people who already saved a Go key.
export function loginChoices(integrations: IntegrationInfo[]): IntegrationChoice[] {
  return integrations
    .filter((integration) => connectMethods(integration).length > 0)
    .filter(
      (integration) =>
        integration.id !== "opencode-go" ||
        integration.connections.some((connection) => connection.type === "credential"),
    )
    .toSorted(
      (a, b) =>
        Number(b.metadata?.source === "mcp") - Number(a.metadata?.source === "mcp") ||
        (integrationPriority.get(a.id) ?? integrationPriority.size) -
          (integrationPriority.get(b.id) ?? integrationPriority.size) ||
        a.name.localeCompare(b.name) ||
        a.id.localeCompare(b.id),
    )
    .map((integration) => ({
      value: integration.id,
      label: integration.name,
      category:
        integration.metadata?.source === "mcp"
          ? "MCP"
          : integrationPriority.has(integration.id)
            ? "Popular"
            : "Services",
      connected: integration.connections.length > 0,
    }))
}

const chooseMethod = Effect.fn("cli.auth.login.method")(function* (methods: ConnectMethod[], target?: string) {
  if (target) return yield* resolveMethod(methods, target)
  if (methods.length === 1) return methods[0]
  yield* requireInteractive("Pass --method when running without an interactive terminal")
  const id = yield* prompt<string>(() =>
    select({
      message: "Select login method",
      options: methods.map((method) => {
        if (method.type === "key") return { value: "key", label: method.label ?? "API key" }
        return { value: method.id, label: method.label }
      }),
    }),
  )
  return yield* resolveMethod(methods, id)
})

const authenticate = Effect.fn("cli.auth.login.authenticate")(function* (
  client: OpenCodeClient,
  integration: IntegrationInfo,
  method: ConnectMethod,
  answer?: FormAnswer,
  claudeConfigDir?: string,
) {
  if (method.type === "key") return yield* keyLogin(client, integration, method, answer)
  if (method.type === "command") return yield* commandLogin(client, integration, method)
  if (method.type === "external") return yield* externalLogin(client, integration, method, answer, claudeConfigDir)
  return yield* oauthLogin(client, integration, method, answer)
})

export const resolveLocalServerStatus = Effect.fn("cli.auth.localServerStatus")(function* () {
  const serverFlag = yield* Effect.serviceOption(Server).pipe(Effect.map(Option.flatten))
  const url = Option.getOrUndefined(serverFlag)
  if (!url) return { local: true as const, url: undefined }
  try {
    const parsed = new URL(url)
    if (isLoopbackHost(parsed.hostname)) return { local: true as const, url }
  } catch {
    // Non-parseable server URL is treated as non-loopback (fail closed).
  }
  return { local: false as const, url }
})

export function remoteClaudeServerError(action: "login" | "logout", url: string): Error {
  return new Error(
    `Local \`claude auth ${action}\` cannot target a remote server (${url}). Run \`ocgnull auth ${action} claude-agent\` directly on the host running that server.`,
  )
}

export function resolveClaudeConfigDir(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim()
  if (!trimmed) return undefined
  if (/[\r\n\0]/u.test(trimmed)) {
    throw new Error("Invalid Claude configDir: contains control characters")
  }
  const expanded = trimmed.startsWith("~/") ? path.join(os.homedir(), trimmed.slice(2)) : trimmed
  return path.resolve(expanded)
}

export const resolveConfiguredClaudeConfigDir = Effect.fn("cli.auth.claudeConfigDir")(function* (
  client: OpenCodeClient,
) {
  const entries = yield* request((signal) => client.config.get({ location }, { signal })).pipe(Effect.option)
  if (Option.isNone(entries)) return undefined
  let found: string | undefined
  for (const entry of entries.value) {
    if (entry.type !== "document") continue
    const provider = entry.info.providers?.["claude-agent"]
    const raw = provider?.settings?.configDir
    if (typeof raw === "string") {
      found = raw
    } else if (Array.isArray(raw)) {
      const first = raw.find((item): item is string => typeof item === "string")
      if (first !== undefined) found = first
    }
  }
  if (!found) return undefined
  return yield* Effect.try({
    try: () => resolveClaudeConfigDir(found),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  })
})

function migrateLegacyClaudeFolder(env: NodeJS.ProcessEnv): void {
  const base = storageRoot(env)
  const legacy = path.join(base, "claude")
  const target = resolveProviderPaths("claude", env).root
  try {
    const legacyStat = fs.lstatSync(legacy)
    if (!legacyStat.isDirectory() || legacyStat.isSymbolicLink()) return
  } catch {
    return
  }
  if (fs.existsSync(target)) return
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 })
    fs.renameSync(legacy, target)
  } catch {
    // Ignore concurrent or cross-device migration errors; target dirs are ensured below.
  }
}

export const runClaudeCodeCli = Effect.fn("cli.auth.claudeCode")(function* (
  action: "login" | "logout",
  configDir?: string,
) {
  if (isStrictEgressEnabled()) {
    return yield* Effect.fail(
      new EgressBlockedError(`claude auth ${action}`, `OCGNULL_STRICT_EGRESS is enabled; external CLI ${action} is blocked`),
    )
  }

  migrateLegacyClaudeFolder(process.env)
  const paths = resolveProviderPaths("claude", process.env)
  const effectiveConfigDir = configDir ?? paths.root
  const env = buildBareIsolatedEnv({
    paths,
    source: process.env,
    preserveMacosUser: true,
    ensureDirs: true,
    extra: {
      CLAUDE_CONFIG_DIR: effectiveConfigDir,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      DISABLE_TELEMETRY: "1",
      DO_NOT_TRACK: "1",
    },
  })

  if (process.platform === "darwin") {
    const unlocked = ensureIsolatedMacOsKeychainSync(paths.home, { forceUnlock: true, createHomeDir: true })
    if (!unlocked) {
      return yield* Effect.fail(
        new Error(`Failed to initialize and unlock the isolated macOS keychain for Claude Code ${action}.`),
      )
    }
  }

  const binary = process.env.OCGNULL_CLAUDE_PATH?.trim() || "claude"
  log.step(`Running \`${binary} auth ${action}\` in isolated profile (${effectiveConfigDir})...`)

  yield* Effect.callback<void, Error>((resume) => {
    const child = spawn(binary, ["auth", action], {
      cwd: paths.home,
      env,
      stdio: "inherit",
    })
    child.once("error", (cause) => {
      const code = (cause as NodeJS.ErrnoException).code
      if (code === "ENOENT") {
        resume(
          Effect.fail(
            new Error(
              `Claude Code binary \`${binary}\` was not found. Install Claude Code or set OCGNULL_CLAUDE_PATH, then run \`ocgnull auth ${action} claude-agent\` again.`,
            ),
          ),
        )
        return
      }
      resume(Effect.fail(new Error(`Failed to launch \`${binary} auth ${action}\`: ${errorMessage(cause)}`)))
    })
    child.once("close", (code, signal) => {
      if (code === 0) {
        resume(Effect.void)
        return
      }
      const detail = signal ? `terminated by signal ${signal}` : `exited with code ${code ?? 1}`
      resume(Effect.fail(new Error(`\`${binary} auth ${action}\` ${detail}`)))
    })
    return Effect.sync(() => {
      if (child.exitCode === null && !child.killed) {
        child.kill("SIGTERM")
      }
    })
  })
})

const externalLogin = Effect.fn("cli.auth.login.external")(function* (
  client: OpenCodeClient,
  integration: IntegrationInfo,
  method: Extract<ConnectMethod, { type: "external" }>,
  answer?: FormAnswer,
  claudeConfigDir?: string,
) {
  if (integration.id === "claude-agent" && method.id === "claude-login") {
    const server = yield* resolveLocalServerStatus()
    if (!server.local) {
      return yield* Effect.fail(remoteClaudeServerError("login", server.url))
    }
    const effectiveConfigDir = claudeConfigDir ?? (yield* resolveConfiguredClaudeConfigDir(client))
    yield* runClaudeCodeCli("login", effectiveConfigDir)
  }
  const progress = spinner()
  progress.start("Saving login method...")
  yield* request((signal) =>
    client.integration.connect.external(
      { integrationID: integration.id, methodID: method.id, answer, location },
      { signal },
    ),
  ).pipe(
    Effect.tap(() => Effect.sync(() => progress.stop(`Saved ${method.label}. Sign-in is managed by ${integration.name}.`))),
    Effect.tapCause(() => Effect.sync(() => progress.stop("Authentication failed", 1))),
  )
})

const keyLogin = Effect.fn("cli.auth.login.key")(function* (
  client: OpenCodeClient,
  integration: IntegrationInfo,
  method: Extract<ConnectMethod, { type: "key" }>,
  answer?: FormAnswer,
) {
  const key = yield* secret(method.label ?? `Enter your ${integration.name} API key`)
  const progress = spinner()
  progress.start("Saving credential...")
  yield* request((signal) =>
    client.integration.connect.key({ integrationID: integration.id, key, answer, location }, { signal }),
  ).pipe(
    Effect.tap(() => Effect.sync(() => progress.stop(`Connected to ${integration.name}`))),
    Effect.tapCause(() => Effect.sync(() => progress.stop("Authentication failed", 1))),
  )
})

export const oauthLogin = Effect.fn("cli.auth.login.oauth")(function* (
  client: OpenCodeClient,
  integration: IntegrationInfo,
  method: Extract<ConnectMethod, { type: "oauth" }>,
  answer?: FormAnswer,
  label?: string,
) {
  const progress = spinner()
  progress.start("Starting authorization...")
  const started = yield* request((signal) =>
    client.integration.oauth.connect(
      { integrationID: integration.id, methodID: method.id, answer, label, location },
      { signal },
    ),
  ).pipe(Effect.tapCause(() => Effect.sync(() => progress.stop("Authentication failed", 1))))
  const attempt = started.data
  yield* Effect.addFinalizer(() =>
    request(() =>
      client.integration.oauth.cancel(
        { integrationID: integration.id, attemptID: attempt.attemptID, location },
        { signal: AbortSignal.timeout(5_000) },
      ),
    ).pipe(Effect.ignore),
  )
  progress.stop("Authorization started")
  log.info(attempt.instructions)
  if (attempt.notice) log.info(attempt.notice)
  log.info(attempt.url)
  if (process.stdin.isTTY && process.stdout.isTTY) yield* openUrl(attempt.url)

  if (attempt.mode === "code") {
    yield* requireInteractive("This login requires an interactive terminal to enter the authorization code")
    const code = yield* prompt<string>(() =>
      text({ message: "Paste the authorization code", validate: (value) => (!value ? "Required" : undefined) }),
    )
    const completing = spinner()
    completing.start("Completing authorization...")
    yield* request((signal) =>
      client.integration.oauth.complete(
        { integrationID: integration.id, attemptID: attempt.attemptID, code, location },
        { signal },
      ),
    ).pipe(
      Effect.tap(() => Effect.sync(() => completing.stop(`Connected to ${integration.name}`))),
      Effect.tapCause(() => Effect.sync(() => completing.stop("Authentication failed", 1))),
    )
    return
  }

  // Clack's spinner captures Ctrl+C and exits the process directly, which would skip the finalizer that
  // cancels the attempt. Waits that can last minutes use plain log lines so Ctrl+C interrupts normally.
  log.step("Waiting for authorization...")
  const wait = waitForOAuth(client, integration.id, attempt.attemptID)
  const status =
    attempt.paste && process.stdin.isTTY && process.stdout.isTTY
      ? yield* Effect.raceFirst(
          wait,
          pasteRedirect(client, integration.id, attempt.attemptID).pipe(Effect.andThen(Effect.never)),
        )
      : yield* wait
  if (status.status === "complete") {
    log.success(`Connected to ${integration.name}`)
    return
  }
  if (status.status === "failed") yield* Effect.fail(new Error(status.message))
  yield* Effect.fail(new Error("Authorization expired"))
})

const commandLogin = Effect.fn("cli.auth.login.command")(function* (
  client: OpenCodeClient,
  integration: IntegrationInfo,
  method: Extract<ConnectMethod, { type: "command" }>,
) {
  const progress = spinner()
  progress.start("Starting authentication command...")
  const started = yield* request((signal) =>
    client.integration.command.connect({ integrationID: integration.id, methodID: method.id, location }, { signal }),
  ).pipe(Effect.tapCause(() => Effect.sync(() => progress.stop("Authentication failed", 1))))
  yield* Effect.addFinalizer(() =>
    request(() =>
      client.integration.command.cancel(
        {
          integrationID: integration.id,
          attemptID: started.data.attemptID,
          location,
        },
        { signal: AbortSignal.timeout(5_000) },
      ),
    ).pipe(Effect.ignore),
  )
  progress.stop("Authentication command started")
  // The status message accumulates the command's stderr; print each completed line once.
  let printed = 0
  log.step("Waiting for authentication command...")
  const status = yield* waitForCommand(client, integration.id, started.data.attemptID, (message) => {
    const end = message.lastIndexOf("\n") + 1
    if (end <= printed) return
    const output = message.slice(printed, end).trim()
    printed = end
    if (output) log.message(output)
  })
  if (status.status === "complete") {
    log.success(`Connected to ${integration.name}`)
    return
  }
  if (status.status === "failed") yield* Effect.fail(new Error(status.message))
  yield* Effect.fail(new Error("Authentication expired"))
})

// Hands the redirect URL to the attempt, which still settles through its status; a rejected paste asks again.
const pasteRedirect = Effect.fn("cli.auth.login.oauth.paste")(function* (
  client: OpenCodeClient,
  integrationID: string,
  attemptID: string,
) {
  while (true) {
    const code = yield* prompt<string>((signal) =>
      text({
        message: "If the browser can't reach this machine, paste the URL it was redirected to",
        validate: (value) => (!value ? "Required" : undefined),
        signal,
      }),
    )
    const pasted = yield* request((signal) =>
      client.integration.oauth.complete({ integrationID, attemptID, code, location }, { signal }),
    ).pipe(
      Effect.as(true),
      Effect.catch((error) => Effect.sync(() => log.error(errorMessage(error))).pipe(Effect.as(false))),
    )
    if (pasted) return
  }
})

const waitForOAuth = Effect.fn("cli.auth.login.oauth.wait")(function* (
  client: OpenCodeClient,
  integrationID: string,
  attemptID: string,
) {
  while (true) {
    const response = yield* request((signal) =>
      client.integration.oauth.status({ integrationID, attemptID, location }, { signal }),
    )
    if (response.data.status !== "pending") return response.data
    yield* Effect.sleep(500)
  }
})

const waitForCommand = Effect.fn("cli.auth.login.command.wait")(function* (
  client: OpenCodeClient,
  integrationID: string,
  attemptID: string,
  update: (message: string) => void,
) {
  while (true) {
    const response = yield* request((signal) =>
      client.integration.command.status({ integrationID, attemptID, location }, { signal }),
    )
    if (response.data.status !== "pending") return response.data
    if (response.data.message) update(response.data.message)
    yield* Effect.sleep(500)
  }
})
