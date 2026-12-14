export * as ClaudeIO from "./io.js"

import type { Options } from "@anthropic-ai/claude-agent-sdk"
import { Global } from "@opencode/util/global"
import {
  buildBareIsolatedEnv,
  ensureIsolatedMacOsKeychainSync,
  isAmbientAuthAllowed,
  resolveProviderPathsFromBase,
} from "@opencode/util/isolation"
import fs from "node:fs"
import { readdir, stat } from "node:fs/promises"
import path from "node:path"
import { which } from "../../../../util/which.js"
import { ClaudeFork } from "./fork.js"
import { ClaudeSDK } from "./sdk.js"

// Everything that reaches outside opencode. Tests swap it for a fake `claude`.
export interface Interface {
  // Undefined uses the SDK's own spawn
  readonly spawn?: Options["spawnClaudeCodeProcess"]
  readonly which: () => string | undefined
  readonly allowBackgroundRefresh?: boolean
  // Before our isolation settings
  readonly env: () => Record<string, string | undefined>
  readonly sessionExists: (sessionID: string, configDir?: string) => Promise<boolean>
  readonly fork: (sessionID: string, messageID: string, configDir?: string) => Promise<ClaudeFork.Result | undefined>
  readonly remove: (sessionID: string, configDir?: string) => Promise<void>
}

function baseDir(source?: NodeJS.ProcessEnv): string {
  return source?.OCGNULL_HOME ? path.resolve(source.OCGNULL_HOME) : path.dirname(Global.Path.data)
}

// The isolated Claude Code profile lives under <OCGNULL_HOME>/providers/claude.
export function defaultFolder(source?: NodeJS.ProcessEnv) {
  return resolveProviderPathsFromBase(baseDir(source), "claude").root
}

const migratedBases = new Set<string>()

/**
 * One-time in-fork migration from legacy `<OCGNULL_HOME>/claude` to `<OCGNULL_HOME>/providers/claude`.
 * Never reads, copies, or touches host `~/.claude`.
 */
export function migrateLegacyFolder(base = baseDir(process.env)): boolean {
  const root = path.resolve(base)
  if (migratedBases.has(root)) return false
  migratedBases.add(root)
  const legacy = path.join(root, "claude")
  const target = resolveProviderPathsFromBase(root, "claude").root
  try {
    const legacyStat = fs.lstatSync(legacy)
    if (!legacyStat.isDirectory() || legacyStat.isSymbolicLink()) return false
  } catch {
    return false
  }
  if (fs.existsSync(target)) return false
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 })
    fs.renameSync(legacy, target)
    return true
  } catch {
    return false
  }
}

const AMBIENT_ANTHROPIC_KEYS = [
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "ANTHROPIC_MODEL",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_DEFAULT_OPUS_MODEL",
] as const

function selectAmbientAuth(source: NodeJS.ProcessEnv): Record<string, string> {
  if (!isAmbientAuthAllowed(source)) return {}
  const keys: string[] = [...AMBIENT_ANTHROPIC_KEYS]
  // Forward cloud credentials only when both ambient auth and that route are explicitly selected.
  if (source.CLAUDE_CODE_USE_BEDROCK) {
    keys.push(
      "CLAUDE_CODE_USE_BEDROCK",
      "CLAUDE_CODE_SKIP_BEDROCK_AUTH",
      "ANTHROPIC_BEDROCK_BASE_URL",
      "AWS_REGION",
      "AWS_DEFAULT_REGION",
      "AWS_PROFILE",
      "AWS_ACCESS_KEY_ID",
      "AWS_SECRET_ACCESS_KEY",
      "AWS_SESSION_TOKEN",
      "AWS_BEARER_TOKEN_BEDROCK",
      "AWS_CONFIG_FILE",
      "AWS_SHARED_CREDENTIALS_FILE",
    )
  }
  if (source.CLAUDE_CODE_USE_VERTEX) {
    keys.push(
      "CLAUDE_CODE_USE_VERTEX",
      "CLAUDE_CODE_SKIP_VERTEX_AUTH",
      "ANTHROPIC_VERTEX_BASE_URL",
      "ANTHROPIC_VERTEX_PROJECT_ID",
      "CLOUD_ML_REGION",
      "GOOGLE_APPLICATION_CREDENTIALS",
      "GOOGLE_CLOUD_PROJECT",
      ...Object.keys(source).filter((key) => key.startsWith("VERTEX_REGION_CLAUDE_")),
    )
  }
  if (source.CLAUDE_CODE_USE_FOUNDRY) {
    keys.push(
      "CLAUDE_CODE_USE_FOUNDRY",
      "CLAUDE_CODE_SKIP_FOUNDRY_AUTH",
      "ANTHROPIC_FOUNDRY_RESOURCE",
      "ANTHROPIC_FOUNDRY_BASE_URL",
      "ANTHROPIC_FOUNDRY_API_KEY",
      "AZURE_TENANT_ID",
      "AZURE_CLIENT_ID",
      "AZURE_CLIENT_SECRET",
    )
  }
  const env: Record<string, string> = {}
  for (const key of keys) {
    const value = source[key]
    if (value !== undefined) env[key] = value
  }
  return env
}

export function clientEnv(
  source: NodeJS.ProcessEnv,
  options?: { readonly platform?: NodeJS.Platform; readonly ensureDirs?: boolean },
): Record<string, string> {
  const paths = resolveProviderPathsFromBase(baseDir(source), "claude")
  return buildBareIsolatedEnv({
    paths,
    source,
    platform: options?.platform,
    preserveMacosUser: true,
    ensureDirs: options?.ensureDirs,
    extra: {
      ...selectAmbientAuth(source),
      CLAUDE_CONFIG_DIR: paths.root,
    },
  })
}

export const real: Interface = {
  which: () => process.env.OCGNULL_CLAUDE_PATH || which("claude") || undefined,
  get allowBackgroundRefresh() {
    return process.env.OCGNULL_ALLOW_BACKGROUND_PROVIDER_REFRESH === "1"
  },
  env: () => {
    migrateLegacyFolder()
    const env = clientEnv(process.env, { ensureDirs: true })
    if (
      process.platform === "darwin" &&
      !ensureIsolatedMacOsKeychainSync(env.HOME, { forceUnlock: true, createHomeDir: true })
    ) {
      throw new Error(`Failed to provision and unlock isolated macOS keychain under ${env.HOME ?? "(missing HOME)"}`)
    }
    return env
  },
  sessionExists: async (sessionID, configDir) => {
    migrateLegacyFolder()
    // Look for the transcript the way the SDK does. Loading the SDK in a worker for this would slow every resume.
    const projects = path.join(configDir ?? defaultFolder(), "projects")
    const folders = await readdir(projects).catch(() => [])
    for (const folder of folders) {
      const file = await stat(path.join(projects, folder, `${sessionID}.jsonl`)).catch(() => undefined)
      if (file && file.size > 0) return true
    }
    return false
  },
  fork: async (sessionID, messageID, configDir) => {
    migrateLegacyFolder()
    try {
      return await inFolder(configDir ?? defaultFolder(), "fork", [sessionID, messageID])
    } catch (error) {
      // Without the worker, a fresh Claude session replays the history instead.
      if (error instanceof WorkerUnavailableError) return undefined
      throw error
    }
  },
  remove: async (sessionID, configDir) => {
    migrateLegacyFolder()
    await inFolder(configDir ?? defaultFolder(), "remove", [sessionID])
  },
}

class WorkerUnavailableError extends Error {}

export const helpers = {
  fork: ClaudeFork.create,
  remove: async (sessionID: string) => {
    const { deleteSession } = await ClaudeSDK.load()
    await deleteSession(sessionID)
  },
}

type HelperResult<Name extends keyof typeof helpers> = Awaited<ReturnType<(typeof helpers)[Name]>>

// The SDK's session helpers take no folder and read CLAUDE_CONFIG_DIR from process.env. A worker has its own, so they
// see another folder without changing it for other sessions.
async function inFolder<Name extends keyof typeof helpers>(
  configDir: string,
  name: Name,
  args: Parameters<(typeof helpers)[Name]>,
): Promise<HelperResult<Name>> {
  const { Worker } = await import("node:worker_threads")
  const paths = resolveProviderPathsFromBase(baseDir(process.env), "claude")
  const env = buildBareIsolatedEnv({
    paths,
    source: process.env,
    preserveMacosUser: true,
    ensureDirs: true,
    extra: { CLAUDE_CONFIG_DIR: configDir },
  })
  if (
    process.platform === "darwin" &&
    !ensureIsolatedMacOsKeychainSync(paths.home, { forceUnlock: true, createHomeDir: true })
  ) {
    throw new Error(`Failed to provision and unlock isolated macOS keychain under ${paths.home}`)
  }
  const worker = new Worker(new URL("./claude-folder-worker.js", import.meta.url), {
    env,
    workerData: { name, args },
  })
  return new Promise<HelperResult<Name>>((resolve, reject) => {
    worker.once("message", (reply) => {
      if ("error" in reply) return reject(reply.error)
      resolve(reply.value)
    })
    // The worker reports helper failures as messages, so an error here means it could not start.
    worker.once("error", (cause) =>
      reject(new WorkerUnavailableError("Claude folder worker failed to start", { cause })),
    )
    worker.once("exit", () => reject(new Error(`Claude session helper ${name} exited without a result`)))
  }).finally(() => worker.terminate())
}
