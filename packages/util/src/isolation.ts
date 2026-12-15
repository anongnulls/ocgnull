import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { storageRoot } from "./global-roots.js"
import {
  ensureIsolatedMacOsKeychainSync,
  invalidateIsolatedMacOsKeychainCache,
  ISOLATED_MACOS_KEYCHAIN_FILENAME,
  ISOLATED_MACOS_KEYCHAIN_PASS_FILENAME,
  resetIsolatedMacOsKeychainCache,
  resolveIsolatedMacOsKeychainPaths,
  type EnsureIsolatedMacOsKeychainOptions,
  type IsolatedMacOsKeychainPaths,
} from "./isolated-macos-keychain.js"

export {
  ensureIsolatedMacOsKeychainSync,
  invalidateIsolatedMacOsKeychainCache,
  ISOLATED_MACOS_KEYCHAIN_FILENAME,
  ISOLATED_MACOS_KEYCHAIN_PASS_FILENAME,
  resetIsolatedMacOsKeychainCache,
  resolveIsolatedMacOsKeychainPaths,
  type EnsureIsolatedMacOsKeychainOptions,
  type IsolatedMacOsKeychainPaths,
}

const TRUTHY_ENV = /^(?:1|true|yes|on)$/i

const BASE_ALLOWLIST = [
  "PATH",
  "LANG",
  "TERM",
  "COLORTERM",
  "TZ",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "NO_COLOR",
  "FORCE_COLOR",
] as const

const WINDOWS_ESSENTIALS = [
  "SYSTEMROOT",
  "SystemRoot",
  "COMSPEC",
  "ComSpec",
  "PATHEXT",
  "WINDIR",
  "windir",
] as const

const MACOS_USER_KEYS = ["USER", "LOGNAME"] as const

const UNIX_SUN_PATH_MAX_DARWIN = 104
const UNIX_SUN_PATH_MAX_LINUX = 108

export interface IsolatedPaths {
  readonly root: string
  readonly home: string
  readonly xdgConfig: string
  readonly xdgData: string
  readonly xdgState: string
  readonly xdgCache: string
  readonly tmp: string
}

export interface BareIsolatedEnvOptions {
  readonly paths: IsolatedPaths
  readonly source?: NodeJS.ProcessEnv
  readonly platform?: NodeJS.Platform
  /** Preserve USER/LOGNAME on macOS only (needed by Claude CLI for per-CLAUDE_CONFIG_DIR Keychain scoping). */
  readonly preserveMacosUser?: boolean
  /** Extra bin directories prepended to PATH (if present). */
  readonly prependBinDirs?: ReadonlyArray<string>
  /** Explicit overrides merged on top of the bare allowlist. Undefined values remove the key. */
  readonly extra?: Readonly<Record<string, string | undefined>>
  /** Create isolated home/xdg/tmp directories with mode 0700 before returning. */
  readonly ensureDirs?: boolean
}

/**
 * Returns true iff `OCGNULL_ALLOW_AMBIENT_AUTH` is explicitly truthy (`1|true|yes|on`, case-insensitive).
 * Defaults to false so host provider API keys, OAuth tokens, and cloud credential files are ignored.
 */
export function isAmbientAuthAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.OCGNULL_ALLOW_AMBIENT_AUTH
  return typeof raw === "string" && TRUTHY_ENV.test(raw.trim())
}

/**
 * Sanitize a driver name or MCP server ID into a safe single path segment under `<OCGNULL_HOME>`.
 * Adds a short SHA-256 suffix when sanitization changes the input so distinct IDs never collide.
 */
export function sanitizeIsolationSegment(id: string): string {
  const trimmed = id.trim()
  const safe = trimmed
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "")
    .slice(0, 64)
  if (safe && safe === trimmed && safe !== "." && safe !== "..") return safe
  const hash = crypto.createHash("sha256").update(id).digest("hex").slice(0, 8)
  return `${safe || "default"}-${hash}`
}

function buildIsolatedPaths(base: string, category: "providers" | "mcp", id: string): IsolatedPaths {
  const segment = sanitizeIsolationSegment(id)
  const root = path.join(base, category, segment)
  const xdg = path.join(root, "xdg")
  return {
    root,
    home: path.join(root, "home"),
    xdgConfig: path.join(xdg, "config"),
    xdgData: path.join(xdg, "data"),
    xdgState: path.join(xdg, "state"),
    xdgCache: path.join(xdg, "cache"),
    tmp: path.join(base, "tmp"),
  }
}

export function resolveProviderPathsFromBase(base: string, driver: string): IsolatedPaths {
  return buildIsolatedPaths(base, "providers", driver)
}

export function resolveProviderPaths(driver: string, env: NodeJS.ProcessEnv = process.env): IsolatedPaths {
  return resolveProviderPathsFromBase(storageRoot(env), driver)
}

export function resolveMcpPathsFromBase(base: string, serverId: string): IsolatedPaths {
  return buildIsolatedPaths(base, "mcp", serverId)
}

export function resolveMcpPaths(serverId: string, env: NodeJS.ProcessEnv = process.env): IsolatedPaths {
  return resolveMcpPathsFromBase(storageRoot(env), serverId)
}

function assertUnlinkedDirectory(dir: string): void {
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false })
  if (stat?.isSymbolicLink()) throw new Error("Cannot use a symlink as an isolated profile directory.")
  if (stat && !stat.isDirectory()) throw new Error("Expected an isolated profile directory.")
}

function profileParents(paths: IsolatedPaths): string[] {
  const group = path.dirname(paths.root)
  return [path.dirname(group), group, paths.root]
}

/** Migration runs before provisioning, so check the same boundaries before moving any files. */
export function migrateLegacyClaudeProfile(base: string): boolean {
  const paths = resolveProviderPathsFromBase(base, "claude")
  for (const dir of profileParents(paths)) assertUnlinkedDirectory(dir)
  const legacy = path.join(base, "claude")
  if (!fs.lstatSync(legacy, { throwIfNoEntry: false })?.isDirectory() || fs.existsSync(paths.root)) return false
  try {
    fs.mkdirSync(path.dirname(paths.root), { recursive: true, mode: 0o700 })
    fs.renameSync(legacy, paths.root)
    return true
  } catch {
    // A concurrent migration may already have populated the destination.
    return false
  }
}

export function ensureIsolatedPathsSync(paths: IsolatedPaths): IsolatedPaths {
  const directories = [
    ...profileParents(paths),
    paths.home,
    path.dirname(paths.xdgConfig),
    paths.xdgConfig,
    paths.xdgData,
    paths.xdgState,
    paths.xdgCache,
    paths.tmp,
  ]
  for (const dir of directories) {
    assertUnlinkedDirectory(dir)
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    assertUnlinkedDirectory(dir)
  }
  return paths
}

/**
 * Claude Code scopes macOS credentials to the literal config path. Resolve
 * system aliases such as /tmp *after* verifying the isolated profile. For
 * a new user-selected folder, leave creation to the client at sign-in.
 */
export function canonicalClaudeConfigDir(directory: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== "darwin") return directory
  let parent = path.resolve(directory)
  assertUnlinkedDirectory(parent)
  const missing: string[] = []
  while (!fs.lstatSync(parent, { throwIfNoEntry: false })) {
    missing.unshift(path.basename(parent))
    parent = path.dirname(parent)
  }
  return path.join(fs.realpathSync(parent), ...missing)
}

/**
 * Build a strictly bare allowlisted child environment for spawned external AI harnesses
 * and local stdio MCP servers. Never forwards dev-toolchain pointers (`CARGO_HOME`,
 * `RUSTUP_HOME`, `GOPATH`, `GIT_CONFIG_GLOBAL`, `SSH_AUTH_SOCK`) or ambient provider/cloud secrets.
 */
export function buildBareIsolatedEnv(options: BareIsolatedEnvOptions): Record<string, string> {
  const source = options.source ?? process.env
  const platform = options.platform ?? process.platform
  const { paths } = options
  if (options.ensureDirs) {
    ensureIsolatedPathsSync(paths)
    if (platform === "darwin" && options.preserveMacosUser === true) {
      ensureIsolatedMacOsKeychainSync(paths.home, { platform })
    }
  }

  const env: Record<string, string> = {}

  for (const key of BASE_ALLOWLIST) {
    const value = source[key]
    if (value !== undefined) env[key] = value
  }
  for (const [key, value] of Object.entries(source)) {
    if (key.startsWith("LC_") && value !== undefined) env[key] = value
  }
  if (platform === "win32") {
    for (const key of WINDOWS_ESSENTIALS) {
      const value = source[key]
      if (value !== undefined) env[key] = value
    }
  }
  if (platform === "darwin" && options.preserveMacosUser) {
    for (const key of MACOS_USER_KEYS) {
      const value = source[key]
      if (value !== undefined && value !== "") env[key] = value
    }
    if (!env.USER) {
      try {
        const username = os.userInfo().username
        if (username) env.USER = username
      } catch {
        // Ignore if userInfo() is unavailable in the current environment.
      }
    }
    if (!env.LOGNAME && env.USER) {
      env.LOGNAME = env.USER
    }
  }

  if (options.prependBinDirs && options.prependBinDirs.length > 0) {
    const sep = platform === "win32" ? ";" : ":"
    const prefix = options.prependBinDirs.filter(Boolean).join(sep)
    if (prefix) {
      env.PATH = env.PATH ? `${prefix}${sep}${env.PATH}` : prefix
    }
  }

  env.HOME = paths.home
  env.USERPROFILE = paths.home
  env.XDG_CONFIG_HOME = paths.xdgConfig
  env.XDG_DATA_HOME = paths.xdgData
  env.XDG_STATE_HOME = paths.xdgState
  env.XDG_CACHE_HOME = paths.xdgCache
  env.TMPDIR = paths.tmp
  env.TMP = paths.tmp
  env.TEMP = paths.tmp

  if (options.extra) {
    for (const [key, value] of Object.entries(options.extra)) {
      if (value === undefined) {
        delete env[key]
      } else {
        env[key] = value
      }
    }
  }

  return env
}

const INTERNAL_SECRET_ENV = /^(?:OPENCODE|OCGNULL)_(?:SERVER_)?PASSWORD$/i

const AMBIENT_SECRET_EXACT = new Set([
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLOUD_PROJECT",
  "CURSOR_API_KEY",
  "COPILOT_GITHUB_TOKEN",
  "HF_TOKEN",
  "HUGGINGFACE_HUB_TOKEN",
  "HUGGING_FACE_HUB_TOKEN",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "AWS_BEARER_TOKEN_BEDROCK",
  "AWS_PROFILE",
  "AZURE_OPENAI_API_KEY",
  "AZURE_CLIENT_SECRET",
  "AZURE_TENANT_ID",
  "AZURE_CLIENT_ID",
  "OPENROUTER_API_KEY",
  "XAI_API_KEY",
  "GROQ_API_KEY",
  "MISTRAL_API_KEY",
  "COHERE_API_KEY",
  "DEEPSEEK_API_KEY",
  "DEEPGRAM_API_KEY",
  "ELEVENLABS_API_KEY",
  "TOGETHER_API_KEY",
  "FIREWORKS_API_KEY",
  "CEREBRAS_API_KEY",
  "DEEPINFRA_API_KEY",
  "PERPLEXITY_API_KEY",
  "ALIBABA_API_KEY",
  "DASHSCOPE_API_KEY",
  "ASSEMBLYAI_API_KEY",
  "BYTEPLUS_API_KEY",
  "CARTESIA_API_KEY",
  "DIGITALOCEAN_API_KEY",
  "META_API_KEY",
  "MINIMAX_API_KEY",
  "MOONSHOT_API_KEY",
  "VENICE_API_KEY",
  "VOLCENGINE_API_KEY",
  "ZAI_API_KEY",
  "VERCEL_AI_GATEWAY_API_KEY",
  "CLOUDFLARE_API_TOKEN",
  "BASETEN_API_KEY",
  "DATABRICKS_TOKEN",
  "SNOWFLAKE_TOKEN",
  "POE_API_KEY",
  "OPENCODE_API_KEY",
])

const AMBIENT_SECRET_SUFFIX = /(?:^|_)(?:API_KEY|ACCESS_KEY|TOKEN|PASSWORD|SECRET|CREDENTIALS|PRIVATE_KEY)$/i
const CLOUD_ENV = /^(?:AWS_|AZURE_|GOOGLE_CLOUD_|GOOGLE_APPLICATION_CREDENTIALS$|CLOUDSDK_|HF_TOKEN_PATH$)/i

/**
 * Copy a host environment for user-facing interactive shells and bash tools, keeping host `HOME`,
 * `PATH`, and normal dev toolchain variables while stripping internal server passwords and
 * (by default, unless `OCGNULL_ALLOW_AMBIENT_AUTH=1`) ambient provider/cloud secrets.
 */
export function stripAmbientSecretsFromEnv(
  source: NodeJS.ProcessEnv | Record<string, string | undefined> | undefined = process.env,
  options?: { readonly allowAmbientAuth?: boolean },
): Record<string, string> {
  const out: Record<string, string> = {}
  if (!source) return out
  const allowAmbient = options?.allowAmbientAuth ?? isAmbientAuthAllowed(source)
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue
    if (INTERNAL_SECRET_ENV.test(key)) continue
    if (!allowAmbient && (AMBIENT_SECRET_EXACT.has(key.toUpperCase()) || AMBIENT_SECRET_SUFFIX.test(key) || CLOUD_ENV.test(key))) continue
    out[key] = value
  }
  return out
}

/**
 * Resolve the Unix socket parent directory for the persistent PTY daemon.
 * Defaults to `<runDir>/pty` (i.e. `<OCGNULL_HOME>/run/pty`) when the resulting
 * socket path fits inside `sockaddr_un.sun_path` (< 104 bytes on macOS, < 108 bytes on Linux);
 * otherwise returns `undefined` so the daemon falls back to `/tmp/opencode-pty-<uid>`.
 */
export function resolvePtySocketDir(options: {
  readonly runDir: string
  readonly env?: NodeJS.ProcessEnv
  readonly platform?: NodeJS.Platform
  readonly uid?: number
}): string | undefined {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  if (platform === "win32") return undefined
  const explicit = env.OCGNULL_PTY_SOCKET_DIR?.trim() || env.OPENCODE_PTY_SOCKET_DIR?.trim()
  if (explicit) return explicit
  const uid = options.uid ?? (typeof process.getuid === "function" ? process.getuid() : 0)
  const candidate = path.join(options.runDir, "pty")
  // opencode-pty appends `opencode-pty-<uid>/<32-hex-chars>.sock`
  const probePath = path.join(candidate, `opencode-pty-${uid}`, `${"0".repeat(32)}.sock`)
  const limit = platform === "darwin" ? UNIX_SUN_PATH_MAX_DARWIN : UNIX_SUN_PATH_MAX_LINUX
  if (Buffer.byteLength(probePath, "utf8") >= limit) return undefined
  return candidate
}
