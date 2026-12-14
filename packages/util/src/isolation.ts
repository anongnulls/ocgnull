import crypto from "node:crypto"
import fs from "node:fs"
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

export function ensureIsolatedPathsSync(paths: IsolatedPaths): IsolatedPaths {
  for (const dir of [
    paths.root,
    paths.home,
    paths.xdgConfig,
    paths.xdgData,
    paths.xdgState,
    paths.xdgCache,
    paths.tmp,
  ]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  }
  return paths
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
      if (value !== undefined) env[key] = value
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
  const explicit = env.OPENCODE_PTY_SOCKET_DIR?.trim()
  if (explicit) return explicit
  const uid = options.uid ?? (typeof process.getuid === "function" ? process.getuid() : 0)
  const candidate = path.join(options.runDir, "pty")
  // opencode-pty appends `opencode-pty-<uid>/<32-hex-chars>.sock`
  const probePath = path.join(candidate, `opencode-pty-${uid}`, `${"0".repeat(32)}.sock`)
  const limit = platform === "darwin" ? UNIX_SUN_PATH_MAX_DARWIN : UNIX_SUN_PATH_MAX_LINUX
  if (Buffer.byteLength(probePath, "utf8") >= limit) return undefined
  return candidate
}
