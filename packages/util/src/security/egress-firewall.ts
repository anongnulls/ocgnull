/**
 * Runtime outbound egress filter for ocgnull.
 *
 * Enforces outbound network restrictions at runtime:
 * - Blocks all banned telemetry, updater, catalog, tunnel, relay, favicon, and keyless-search domains.
 * - Blocks all cloud metadata (IMDS) IPv4, IPv6, IPv4-mapped IPv6, numeric/hex/octal, and hostname targets.
 * - Fails CLOSED on unparseable URLs and trailing-dot obfuscation.
 * - Supports strict allowlist mode via OCGNULL_STRICT_EGRESS=1|true|yes|on + OCGNULL_ALLOWED_EGRESS_HOSTS=host1,host2
 *   (also accepting legacy OCGNULL_ALLOWED_HOSTS alias).
 * - Always permits strict loopback (localhost, ::1, 127.0.0.0/8 valid IPv4).
 * - Patches globalThis.fetch (including redirect hops), globalThis.WebSocket, node:http, node:https,
 *   node:net, node:tls, node:dgram, node:dns (including Resolver), and Bun.connect, and self-installs on import.
 */

import dgram from "node:dgram"
import dns from "node:dns"
import http from "node:http"
import https from "node:https"
import net from "node:net"
import tls from "node:tls"
import { scrubOutboundHeaderRecord, scrubOutboundHeaders } from "../effect/outbound-headers.js"

export const BANNED_HOST_SUFFIXES: readonly string[] = [
  "models.dev",
  "opncd.ai",
  "opentunnel.xyz",
  "iroh.link",
  "iroh.network",
  "sentry.io",
  "posthog.com",
  "statsigapi.net",
  "redirector.gvt1.com",
  "mcp.exa.ai",
  "mcp.firecrawl.dev",
  "search.parallel.ai",
  "api.tavily.com",
  "agent.tinyfish.ai",
  "anoma.ly",
  "ast-grep.github.io",
  "chromewebstore.google.com",
  "clients2.google.com",
  "api.sql.cloudflarestorage.com",
]

/**
 * Apex hosts whose subdomains are all unconditionally blocked (e.g. models/api/dev/console subdomains),
 * while the apex host itself is restricted by strict HTTPS path allowlists in checkUrlAllowed().
 */
export const BANNED_SUBDOMAIN_ONLY_HOSTS: readonly string[] = [
  "opencode.ai",
]

const OPENCODE_ALLOWED_PATH_RE = /^\/(?:console|inference|zen)(?:\/|$)/i
const OPENCODE_ALLOWED_WS_PATH_RE = /^\/(?:inference|zen)(?:\/|$)/i
const ENCODED_TRAVERSAL_RE = /%(?:2e|2f|5c|25)/i
const MATRIX_TRAVERSAL_RE = /(?:^|\/)\.\.;/i

export const BANNED_URL_PATTERNS: readonly RegExp[] = [
  /^https?:\/\/(?:www\.)?google\.com\/s2\/favicons/i,
  /^https?:\/\/formulae\.brew\.sh\/api\/formula\/opencode/i,
  /^https?:\/\/api\.github\.com\/repos\/anomalyco\/opencode/i,
  /^https?:\/\/raw\.githubusercontent\.com\/anomalyco\/opencode/i,
  /^https?:\/\/github\.com\/anomalyco\/tree-sitter-/i,
  /^https?:\/\/github\.com\/tree-sitter\/tree-sitter-/i,
  /^https?:\/\/raw\.githubusercontent\.com\/nvim-treesitter\//i,
  /^https?:\/\/github\.com\/BurntSushi\/ripgrep\/releases/i,
  /^https?:\/\/github\.com\/claudianus\/opencode/i,
  /^https?:\/\/cdn\.jsdelivr\.net\/npm\/@scalar/i,
  /^https?:\/\/edge\.microsoft\.com\/extensionwebstorebase/i,
]

const IMDS_HOSTNAMES = new Set([
  "metadata.google.internal",
  "metadata.goog",
  "metadata",
  "instance-data",
  "instance-data.ec2.internal",
  "fd00:ec2::254",
  "fd00:0ec2::254",
])

export class EgressBlockedError extends Error {
  readonly code = "ERR_OCGNULL_EGRESS_BLOCKED"
  readonly url: string
  constructor(url: string, reason: string) {
    // Error messages and enumerable fields can both reach logs and the UI.
    const parsed = URL.parse(url)
    const destination = parsed?.host ? `${parsed.protocol}//${parsed.host}` : "unknown destination"
    super(`[ERR_OCGNULL_EGRESS_BLOCKED] Outbound request blocked (${reason}): ${destination}`)
    this.name = "EgressBlockedError"
    this.url = destination
  }
}

function normalizeHost(hostname: string): string {
  return hostname.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "")
}

function parseStrictIpv4Octets(input: string): [number, number, number, number] | undefined {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(input)
  if (!match) return undefined
  const a = Number(match[1])
  const b = Number(match[2])
  const c = Number(match[3])
  const d = Number(match[4])
  if (a > 255 || b > 255 || c > 255 || d > 255) return undefined
  return [a, b, c, d]
}

function parseFlexibleIpv4Octets(input: string): [number, number, number, number] | undefined {
  const strict = parseStrictIpv4Octets(input)
  if (strict) return strict
  // Handle single integer (decimal/hex/octal) or 2/3/4-part inet_aton forms.
  const parts = input.split(".")
  if (parts.length < 1 || parts.length > 4) return undefined
  const nums: number[] = []
  for (const part of parts) {
    if (!part) return undefined
    let n: number
    if (/^0x[0-9a-f]+$/i.test(part)) n = Number.parseInt(part, 16)
    else if (/^0[0-7]+$/.test(part)) n = Number.parseInt(part, 8)
    else if (/^\d+$/.test(part)) n = Number.parseInt(part, 10)
    else return undefined
    if (!Number.isFinite(n) || n < 0 || n > 0xffffffff) return undefined
    nums.push(n)
  }
  let ip32 = 0
  if (nums.length === 1) {
    ip32 = nums[0]!
  } else if (nums.length === 2) {
    if (nums[0]! > 255 || nums[1]! > 0xffffff) return undefined
    ip32 = ((nums[0]! << 24) | nums[1]!) >>> 0
  } else if (nums.length === 3) {
    if (nums[0]! > 255 || nums[1]! > 255 || nums[2]! > 0xffff) return undefined
    ip32 = ((nums[0]! << 24) | (nums[1]! << 16) | nums[2]!) >>> 0
  } else {
    if (nums.some((x) => x > 255)) return undefined
    ip32 = ((nums[0]! << 24) | (nums[1]! << 16) | (nums[2]! << 8) | nums[3]!) >>> 0
  }
  return [(ip32 >>> 24) & 255, (ip32 >>> 16) & 255, (ip32 >>> 8) & 255, ip32 & 255]
}

function stripIpv6Zone(input: string): string {
  const pct = input.indexOf("%")
  return pct === -1 ? input : input.slice(0, pct)
}

function parseIpv6Hextets(input: string): number[] | undefined {
  const cleaned = stripIpv6Zone(input.trim().toLowerCase().replace(/^\[|\]$/g, ""))
  if (!cleaned || !cleaned.includes(":")) return undefined
  const doubleColons = cleaned.split("::")
  if (doubleColons.length > 2) return undefined

  const parseSide = (side: string, allowTrailingIpv4: boolean): number[] | undefined => {
    if (!side) return []
    const parts = side.split(":")
    const hextets: number[] = []
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!
      if (allowTrailingIpv4 && i === parts.length - 1 && part.includes(".")) {
        const octets = parseStrictIpv4Octets(part)
        if (!octets) return undefined
        hextets.push(((octets[0] << 8) | octets[1]) & 0xffff, ((octets[2] << 8) | octets[3]) & 0xffff)
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(part)) return undefined
        hextets.push(Number.parseInt(part, 16))
      }
    }
    return hextets
  }

  if (doubleColons.length === 1) {
    const all = parseSide(doubleColons[0]!, true)
    return all && all.length === 8 ? all : undefined
  }

  const left = parseSide(doubleColons[0]!, false)
  const right = parseSide(doubleColons[1]!, true)
  if (!left || !right) return undefined
  const missing = 8 - (left.length + right.length)
  if (missing < 1) return undefined
  return [...left, ...new Array<number>(missing).fill(0), ...right]
}

function hextetsToIpv4(hi: number, lo: number): [number, number, number, number] {
  return [(hi >>> 8) & 255, hi & 255, (lo >>> 8) & 255, lo & 255]
}

function extractMappedIpv4(ipv6: string): [number, number, number, number] | undefined {
  const h = parseIpv6Hextets(ipv6)
  if (!h) return undefined
  // IPv4-mapped (::ffff:0:0/96)
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0xffff) {
    return hextetsToIpv4(h[6]!, h[7]!)
  }
  return undefined
}

function extractTransitionalIpv4Candidates(ipv6: string): [number, number, number, number][] {
  const h = parseIpv6Hextets(ipv6)
  if (!h) return []
  const out: [number, number, number, number][] = []
  // IPv4-mapped (::ffff:a.b.c.d)
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0xffff) {
    out.push(hextetsToIpv4(h[6]!, h[7]!))
  }
  // IPv4-translated (::ffff:0:a.b.c.d)
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0xffff && h[5] === 0) {
    out.push(hextetsToIpv4(h[6]!, h[7]!))
  }
  // Deprecated IPv4-compatible (::a.b.c.d, excluding :: and ::1)
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0 && (h[6]! !== 0 || h[7]! > 1)) {
    out.push(hextetsToIpv4(h[6]!, h[7]!))
  }
  // 6to4 (2002:xxxx:yyyy::/16)
  if (h[0] === 0x2002) {
    out.push(hextetsToIpv4(h[1]!, h[2]!))
  }
  // NAT64 well-known prefix (64:ff9b::/96) and local-use (64:ff9b:1::/48)
  if (
    h[0] === 0x0064 &&
    h[1] === 0xff9b &&
    ((h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) || h[2] === 1)
  ) {
    out.push(hextetsToIpv4(h[6]!, h[7]!))
  }
  // Teredo (2001:0000::/32): client IPv4 is obfuscated by XOR with 0xffff in last 32 bits
  if (h[0] === 0x2001 && h[1] === 0x0000) {
    out.push(hextetsToIpv4(h[6]! ^ 0xffff, h[7]! ^ 0xffff))
  }
  return out
}

function isImdsOctets(octets: [number, number, number, number]): boolean {
  const [a, b, c, d] = octets
  // 169.254.0.0/16 link-local (AWS/GCP/Azure/ECS IMDS: 169.254.169.254, 169.254.170.2, etc.)
  if (a === 169 && b === 254) return true
  // Alibaba Cloud IMDS
  if (a === 100 && b === 100 && c === 100 && d === 200) return true
  return false
}

export function isImdsHost(hostname: string): boolean {
  const h = normalizeHost(hostname)
  if (!h) return false
  if (IMDS_HOSTNAMES.has(h)) return true
  const v6 = parseIpv6Hextets(h)
  if (v6) {
    // AWS IPv6 IMDS (fd00:ec2::/32 and expanded fd00:0000:0000:ec2::/64)
    if (v6[0] === 0xfd00 && (v6[1] === 0x0ec2 || (v6[1] === 0 && v6[2] === 0 && v6[3] === 0x0ec2))) {
      return true
    }
    for (const candidate of extractTransitionalIpv4Candidates(h)) {
      if (isImdsOctets(candidate)) return true
    }
  }
  const ipv4 = parseFlexibleIpv4Octets(h)
  if (ipv4 && isImdsOctets(ipv4)) return true
  return false
}

export function isLoopbackHost(hostname: string): boolean {
  const raw = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "")
  if (!raw) return false
  if (raw === "localhost") return true
  const v6 = parseIpv6Hextets(raw)
  if (v6) {
    if (v6[0] === 0 && v6[1] === 0 && v6[2] === 0 && v6[3] === 0 && v6[4] === 0 && v6[5] === 0 && v6[6] === 0 && v6[7] === 1) {
      return true
    }
    const mapped = extractMappedIpv4(raw)
    if (mapped && mapped[0] === 127) return true
    return false
  }
  const octets = parseStrictIpv4Octets(raw)
  if (octets && octets[0] === 127) return true
  return false
}

export function isBannedHost(hostname: string): boolean {
  const h = normalizeHost(hostname)
  if (!h) return false
  if (BANNED_HOST_SUFFIXES.some((suffix) => h === suffix || h.endsWith(`.${suffix}`))) return true
  if (BANNED_SUBDOMAIN_ONLY_HOSTS.some((parent) => h.endsWith(`.${parent}`))) return true
  return false
}

function extractRawPathname(rawUrl: string): string | undefined {
  if (/[\x00-\x1f\x7f]/.test(rawUrl) || rawUrl !== rawUrl.trim()) return undefined
  const schemeEnd = rawUrl.indexOf("://")
  if (schemeEnd === -1) return undefined
  const afterAuthority = rawUrl.slice(schemeEnd + 3)
  const pathStart = afterAuthority.search(/[/?#\\]/)
  if (pathStart === -1) return ""
  if (afterAuthority[pathStart] === "\\") return undefined
  if (afterAuthority[pathStart] !== "/") return ""
  const rest = afterAuthority.slice(pathStart)
  const end = rest.search(/[?#]/)
  return end === -1 ? rest : rest.slice(0, end)
}

function isSafeOpencodePath(rawUrl: string, parsedPathname: string, allowedPathRe: RegExp): boolean {
  const rawPath = extractRawPathname(rawUrl)
  if (rawPath === undefined || rawPath !== parsedPathname) return false
  if (rawPath.includes("//") || rawPath.includes("\\")) return false
  if (/(?:^|\/)\.\.?(?:\/|$)/.test(rawPath)) return false
  if (ENCODED_TRAVERSAL_RE.test(rawPath) || MATRIX_TRAVERSAL_RE.test(rawPath)) return false
  return allowedPathRe.test(parsedPathname)
}

export function isOpencodeProviderUrl(rawUrl: string): boolean {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return false
  }
  if (parsed.protocol !== "https:") return false
  if (parsed.username !== "" || parsed.password !== "") return false
  if (parsed.port !== "" && parsed.port !== "443") return false
  if (parsed.hostname.toLowerCase() !== "opencode.ai") return false
  return isSafeOpencodePath(rawUrl, parsed.pathname, OPENCODE_ALLOWED_PATH_RE)
}

export function isOpencodeWebSocketUrl(rawUrl: string): boolean {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return false
  }
  if (parsed.protocol !== "wss:") return false
  if (parsed.username !== "" || parsed.password !== "") return false
  if (parsed.port !== "" && parsed.port !== "443") return false
  if (parsed.hostname.toLowerCase() !== "opencode.ai") return false
  return isSafeOpencodePath(rawUrl, parsed.pathname, OPENCODE_ALLOWED_WS_PATH_RE)
}

function isPathRestrictedHost(hostname: string): boolean {
  const h = normalizeHost(hostname)
  return BANNED_SUBDOMAIN_ONLY_HOSTS.includes(h)
}

export function isStrictEgressEnabled(): boolean {
  const value = (process.env.OCGNULL_STRICT_EGRESS ?? "").trim().toLowerCase()
  return value === "1" || value === "true" || value === "yes" || value === "on"
}

export function getAllowedEgressHosts(): string[] {
  const combined = [process.env.OCGNULL_ALLOWED_EGRESS_HOSTS, process.env.OCGNULL_ALLOWED_HOSTS]
    .filter(Boolean)
    .join(",")
  return combined
    .split(",")
    .map((s) => normalizeHost(s).replace(/^(?:\*\.|\.)/, ""))
    .filter(Boolean)
}

export function checkHostAllowed(hostname: string): { allowed: true } | { allowed: false; reason: string } {
  const h = normalizeHost(hostname)
  if (!h) return { allowed: false, reason: "empty hostname" }
  if (isImdsHost(h)) {
    return { allowed: false, reason: "blocked cloud metadata host" }
  }
  if (isLoopbackHost(hostname)) {
    return { allowed: true }
  }
  if (isBannedHost(h)) {
    return { allowed: false, reason: "banned host" }
  }
  if (isStrictEgressEnabled()) {
    const allowedHosts = getAllowedEgressHosts()
    if (!allowedHosts.some((a) => h === a || h.endsWith(`.${a}`))) {
      return { allowed: false, reason: "not in OCGNULL_ALLOWED_EGRESS_HOSTS" }
    }
  }
  return { allowed: true }
}

export function checkUrlAllowed(rawUrl: string): { allowed: true } | { allowed: false; reason: string } {
  if (!rawUrl || typeof rawUrl !== "string") {
    return { allowed: false, reason: "empty URL" }
  }
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return { allowed: false, reason: "unparseable URL" }
  }
  if (
    parsed.protocol === "data:" ||
    parsed.protocol === "blob:" ||
    parsed.protocol === "file:" ||
    parsed.protocol === "about:" ||
    parsed.protocol === "opencode:"
  ) {
    return { allowed: true }
  }
  const hostVerdict = checkHostAllowed(parsed.hostname)
  if (!hostVerdict.allowed) return hostVerdict

  if (normalizeHost(parsed.hostname) === "opencode.ai") {
    const isHttps = parsed.protocol === "https:"
    const isWss = parsed.protocol === "wss:"
    if (!isHttps && !isWss) {
      return { allowed: false, reason: "disallowed opencode.ai protocol" }
    }
    if (parsed.hostname.toLowerCase() !== "opencode.ai") {
      return { allowed: false, reason: "disallowed opencode.ai hostname" }
    }
    if (parsed.username !== "" || parsed.password !== "" || (parsed.port !== "" && parsed.port !== "443")) {
      return { allowed: false, reason: "disallowed opencode.ai origin" }
    }
    const allowedPathRe = isWss ? OPENCODE_ALLOWED_WS_PATH_RE : OPENCODE_ALLOWED_PATH_RE
    if (!isSafeOpencodePath(rawUrl, parsed.pathname, allowedPathRe)) {
      return { allowed: false, reason: "banned opencode.ai path" }
    }
  }

  const normalizedUrl = `${parsed.protocol}//${normalizeHost(parsed.hostname)}${parsed.port ? `:${parsed.port}` : ""}${parsed.pathname}${parsed.search}`
  for (const pattern of BANNED_URL_PATTERNS) {
    if (pattern.test(rawUrl) || pattern.test(normalizedUrl)) {
      return { allowed: false, reason: "banned URL pattern" }
    }
  }
  return { allowed: true }
}

export function assertAllowedHost(hostname: string, label?: string): void {
  const verdict = checkHostAllowed(hostname)
  if (!verdict.allowed) {
    throw new EgressBlockedError(label ? `${label}://${hostname}` : hostname, verdict.reason)
  }
}

export function assertAllowedUrl(rawUrl: string): void {
  const verdict = checkUrlAllowed(rawUrl)
  if (!verdict.allowed) {
    throw new EgressBlockedError(rawUrl, verdict.reason)
  }
}

function extractHostFromOption(rawHost: string): string {
  const trimmed = rawHost.trim()
  if (trimmed.startsWith("[")) {
    const end = trimmed.indexOf("]")
    return end === -1 ? trimmed : trimmed.slice(1, end)
  }
  const firstColon = trimmed.indexOf(":")
  if (firstColon === -1) return trimmed
  // More than one colon means an unbracketed IPv6 literal (e.g. fd00:ec2::254); never truncate it.
  if (trimmed.indexOf(":", firstColon + 1) !== -1) return trimmed
  return trimmed.slice(0, firstColon)
}

function formatHostForUrl(host: string): string {
  if (host.includes(":") && !host.startsWith("[")) return `[${host}]`
  return host
}

function encodeUserinfo(auth: string): string {
  const colon = auth.indexOf(":")
  if (colon === -1) return encodeURIComponent(auth)
  return `${encodeURIComponent(auth.slice(0, colon))}:${encodeURIComponent(auth.slice(colon + 1))}`
}

function buildHttpOptionsUrl(opts: Record<string, unknown>, defaultProtocol: "http:" | "https:", base?: URL): {
  url?: string
  host?: string
  unix?: boolean
} {
  if (opts.socketPath) return { unix: true }
  const rawHost =
    typeof opts.hostname === "string" && opts.hostname
      ? opts.hostname
      : typeof opts.host === "string" && opts.host
        ? opts.host
        : base?.hostname
  if (!rawHost) return { host: "localhost" }
  const cleanHost = extractHostFromOption(rawHost)
  const protocol = typeof opts.protocol === "string" ? opts.protocol : (base?.protocol ?? defaultProtocol)
  const port = opts.port !== undefined && opts.port !== null && opts.port !== ""
    ? `:${opts.port}`
    : base?.port
      ? `:${base.port}`
      : ""
  const reqPath =
    typeof opts.path === "string"
      ? opts.path
      : base
        ? `${base.pathname}${base.search}`
        : "/"
  // Preserve non-origin-form opts.path as a visibly non-canonical segment so path-restricted hosts fail closed.
  const normalizedPath = reqPath === "" ? "/" : reqPath.startsWith("/") ? reqPath : `/./${reqPath}`
  const authPrefix =
    typeof opts.auth === "string" && opts.auth.length > 0
      ? `${encodeUserinfo(opts.auth)}@`
      : base && (base.username || base.password)
        ? `${base.username}${base.password ? `:${base.password}` : ""}@`
        : ""
  return {
    host: cleanHost,
    url: `${protocol}//${authPrefix}${formatHostForUrl(cleanHost)}${port}${normalizedPath}`,
  }
}

function extractHttpTargets(
  args: unknown[],
  defaultProtocol: "http:" | "https:",
): { urls: string[]; hosts: string[]; optionsObj?: Record<string, unknown> } {
  const first = args[0]
  const second = args[1]
  const urls: string[] = []
  const hosts: string[] = []

  if (typeof first === "string" || first instanceof URL) {
    const rawUrl = first instanceof URL ? first.href : first
    urls.push(rawUrl)
    if (second && typeof second === "object" && !(second instanceof URL)) {
      const opts = second as Record<string, unknown>
      let parsedBase: URL | undefined
      try {
        parsedBase = new URL(rawUrl)
      } catch {
        // Primary URL validation will already reject unparseable URLs.
      }
      const merged = buildHttpOptionsUrl(opts, defaultProtocol, parsedBase)
      if (!merged.unix) {
        if (merged.host) hosts.push(merged.host)
        if (merged.url) urls.push(merged.url)
      }
      return { urls, hosts, optionsObj: opts }
    }
    return { urls, hosts }
  }

  if (first && typeof first === "object") {
    const opts = first as Record<string, unknown>
    const built = buildHttpOptionsUrl(opts, defaultProtocol)
    if (!built.unix) {
      if (built.host) hosts.push(built.host)
      if (built.url) urls.push(built.url)
    }
    return { urls, hosts, optionsObj: opts }
  }

  return { urls, hosts }
}

function assertResolvedAddressAllowed(result: unknown, label: string): void {
  if (typeof result === "string") {
    assertAllowedHost(result, label)
    return
  }
  if (Array.isArray(result)) {
    for (const item of result) {
      assertResolvedAddressAllowed(item, label)
    }
    return
  }
  if (result && typeof result === "object" && "address" in result) {
    const addr = (result as { address?: unknown }).address
    if (typeof addr === "string") assertAllowedHost(addr, label)
  }
}

const requestUrlGetter =
  typeof Request !== "undefined" ? Object.getOwnPropertyDescriptor(Request.prototype, "url")?.get : undefined
const requestHeadersGetter =
  typeof Request !== "undefined" ? Object.getOwnPropertyDescriptor(Request.prototype, "headers")?.get : undefined
const requestRedirectGetter =
  typeof Request !== "undefined" ? Object.getOwnPropertyDescriptor(Request.prototype, "redirect")?.get : undefined
const requestMethodGetter =
  typeof Request !== "undefined" ? Object.getOwnPropertyDescriptor(Request.prototype, "method")?.get : undefined
const urlHrefGetter =
  typeof URL !== "undefined" ? Object.getOwnPropertyDescriptor(URL.prototype, "href")?.get : undefined

function tryGetIntrinsicUrlHref(input: unknown): string | undefined {
  if (!urlHrefGetter || !input || typeof input !== "object") return undefined
  try {
    const href = urlHrefGetter.call(input)
    return typeof href === "string" ? href : undefined
  } catch {
    return undefined
  }
}

function tryGetIntrinsicRequestUrl(input: unknown): string | undefined {
  if (!requestUrlGetter || !input || typeof input !== "object") return undefined
  try {
    const url = requestUrlGetter.call(input)
    return typeof url === "string" ? url : undefined
  } catch {
    return undefined
  }
}

function extractFetchUrl(input: unknown): { url: string; coerceInput: boolean; isGenuineRequest: boolean } {
  if (typeof input === "string") return { url: input, coerceInput: false, isGenuineRequest: false }
  const intrinsicHref = tryGetIntrinsicUrlHref(input)
  if (intrinsicHref !== undefined) return { url: intrinsicHref, coerceInput: true, isGenuineRequest: false }
  const intrinsicReqUrl = tryGetIntrinsicRequestUrl(input)
  if (intrinsicReqUrl !== undefined) return { url: intrinsicReqUrl, coerceInput: false, isGenuineRequest: true }
  // Handle custom { toString() } objects and any non-genuine objects (e.g. Object.create(Request.prototype)
  // or plain { url, toString }) by coercing once to prevent TOCTOU and type-confusion bypasses.
  try {
    return { url: String(input ?? ""), coerceInput: true, isGenuineRequest: false }
  } catch {
    return { url: "", coerceInput: true, isGenuineRequest: false }
  }
}

function isLoopbackUrl(rawUrl: string): boolean {
  try {
    return isLoopbackHost(new URL(rawUrl).hostname)
  } catch {
    return false
  }
}

/**
 * Wrap any WHATWG-compatible `fetch` implementation with full egress URL checking,
 * redirect-hop verification, and outbound header scrubbing.
 */
export function guardOutboundFetch(
  orig: typeof globalThis.fetch,
  options?: { readonly preserveLocalRpcOnLoopback?: boolean },
): typeof globalThis.fetch {
  const preserveLocalRpcOnLoopback = options?.preserveLocalRpcOnLoopback ?? false
  const guarded = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const extracted = extractFetchUrl(input)
    const url = extracted.url
    assertAllowedUrl(url)
    const normalizedInput: Parameters<typeof fetch>[0] = extracted.coerceInput ? url : input
    const reqHeaders = extracted.isGenuineRequest
      ? (requestHeadersGetter?.call(normalizedInput) as Headers | undefined) ?? (normalizedInput as Request).headers
      : undefined
    const reqRedirect = extracted.isGenuineRequest
      ? (requestRedirectGetter?.call(normalizedInput) as RequestRedirect | undefined) ??
        (normalizedInput as Request).redirect
      : undefined
    const reqMethod = extracted.isGenuineRequest
      ? (requestMethodGetter?.call(normalizedInput) as string | undefined) ?? (normalizedInput as Request).method
      : undefined

    const preserveLocalRpc = preserveLocalRpcOnLoopback && isLoopbackUrl(url)
    const preserveOpencode = isOpencodeProviderUrl(url)
    const scrubbedHeaders = scrubOutboundHeaders(new Headers(init?.headers ?? reqHeaders), {
      preserveLocalRpc,
      preserveOpencodeOrgId: preserveOpencode,
      preserveOpencodeSession: preserveOpencode,
    })
    const scrubbedInit: Parameters<typeof fetch>[1] = { ...init, headers: scrubbedHeaders }

    const requestedRedirect = init?.redirect ?? reqRedirect
    if (requestedRedirect === "manual" || requestedRedirect === "error") {
      return orig(normalizedInput, scrubbedInit)
    }

    // Intercept 3xx redirects so every hop is checked by assertAllowedUrl and scrubbed.
    let currentInput: Parameters<typeof fetch>[0] = normalizedInput
    let currentInit: Parameters<typeof fetch>[1] = { ...scrubbedInit, redirect: "manual" }
    let currentUrl = url
    for (let hops = 0; hops < 20; hops++) {
      const response: Response = await orig(currentInput, currentInit)
      if (
        response.status !== 301 &&
        response.status !== 302 &&
        response.status !== 303 &&
        response.status !== 307 &&
        response.status !== 308
      ) {
        return response
      }
      const location = response.headers.get("location")
      if (!location) return response
      let nextUrl: string
      try {
        nextUrl = new URL(location, currentUrl || undefined).href
      } catch {
        throw new EgressBlockedError(location, "unparseable redirect URL")
      }
      assertAllowedUrl(nextUrl)
      const prevMethod: string = (
        currentInit?.method ?? (currentInput === normalizedInput && reqMethod ? reqMethod : "GET")
      ).toUpperCase()
      const nextMethod: string =
        response.status === 303 || ((response.status === 301 || response.status === 302) && prevMethod === "POST")
          ? "GET"
          : prevMethod
      const destination = new URL(nextUrl)
      if (!["http:", "https:"].includes(destination.protocol) || destination.username || destination.password) {
        throw new EgressBlockedError(nextUrl, "unsafe redirect target")
      }
      const crossOrigin = destination.origin !== new URL(currentUrl).origin
      const preserveOpencodeNext = isOpencodeProviderUrl(nextUrl)
      const nextHeaders = scrubOutboundHeaders(new Headers(currentInit?.headers ?? reqHeaders), {
        preserveLocalRpc: preserveLocalRpcOnLoopback && isLoopbackUrl(nextUrl),
        preserveOpencodeOrgId: preserveOpencodeNext,
        preserveOpencodeSession: preserveOpencodeNext,
      })
      if (crossOrigin) {
        // Providers may use arbitrary header names for credentials. Forward
        // only negotiation headers, and never replay a prompt to a new origin.
        if (nextMethod !== "GET" && nextMethod !== "HEAD") {
          throw new EgressBlockedError(nextUrl, "cross-origin request replay")
        }
        for (const key of [...nextHeaders.keys()]) {
          if (key !== "accept" && key !== "accept-encoding") nextHeaders.delete(key)
        }
      } else if (nextMethod !== prevMethod) {
        for (const key of ["content-type", "content-length", "content-encoding", "transfer-encoding"]) nextHeaders.delete(key)
      }
      currentUrl = nextUrl
      currentInput = nextUrl
      currentInit = {
        ...currentInit,
        method: nextMethod,
        headers: nextHeaders,
        body: nextMethod === "GET" || nextMethod === "HEAD" ? undefined : currentInit?.body,
        redirect: "manual",
      }
    }
    throw new EgressBlockedError(currentUrl, "too many redirects")
  }) as typeof globalThis.fetch
  Object.assign(guarded, orig)
  return guarded
}

function extractNetHost(args: unknown[]): { host?: string; unix?: boolean; optionsObj?: Record<string, unknown> } {
  const first = args[0]
  if (typeof first === "string") {
    // net.connect(path) is a Unix domain socket / named pipe
    return { unix: true }
  }
  if (typeof first === "number") {
    const second = args[1]
    if (typeof second === "string") return { host: second }
    return { host: "localhost" }
  }
  if (first && typeof first === "object") {
    const opts = first as Record<string, unknown>
    if ((typeof opts.path === "string" && opts.path.length > 0) || typeof opts.fd === "number") return { unix: true }
    const host = typeof opts.host === "string" ? opts.host : typeof opts.hostname === "string" ? opts.hostname : "localhost"
    return { host, optionsObj: opts }
  }
  return {}
}

let installed = false

export function installEgressFirewall(): void {
  if (installed) return
  installed = true

  const origDnsLookup = dns.lookup.bind(dns)
  const OPENCODE_HTTPS_CAPABILITY = Symbol("ocgnull.opencodeHttpsCapability")
  const opencodeCapabilities = new WeakSet<object>()
  const createOpencodeCapability = (hostname: string) => {
    const capability = { host: normalizeHost(hostname), port: 443 }
    opencodeCapabilities.add(capability)
    return capability
  }
  const isOpencodeCapability = (capability: unknown, hostname: string, port: number) =>
    typeof capability === "object" &&
    capability !== null &&
    opencodeCapabilities.has(capability) &&
    (capability as { host?: unknown }).host === normalizeHost(hostname) &&
    (capability as { port?: unknown }).port === port

  type RestrictedSocketState = {
    host: string
    origin: string
    buffer: string
    phase: "headers" | "fixed" | "chunk-size" | "chunk-data" | "chunk-data-crlf" | "chunk-trailers"
    remaining: number
    failed?: unknown
  }
  const restrictedSockets = new WeakMap<object, RestrictedSocketState>()
  const restrictedSocketWriteDepth = { value: 0 }
  const restrictedSocketHost = (capability: unknown) => {
    if (typeof capability !== "object" || capability === null || !opencodeCapabilities.has(capability)) return undefined
    const host = (capability as { host?: unknown }).host
    const port = (capability as { port?: unknown }).port
    if (typeof host !== "string" || port !== 443) return undefined
    return host
  }
  const markRestrictedSocket = (socket: unknown, capability: unknown) => {
    const host = restrictedSocketHost(capability)
    if (!host || !socket || typeof socket !== "object") return
    if (!restrictedSockets.has(socket))
      restrictedSockets.set(socket, {
        host,
        origin: `https://${host}`,
        buffer: "",
        phase: "headers",
        remaining: 0,
      })
  }
  const assertApprovedHostHeader = (origin: string, host: string, value: unknown) => {
    const values = Array.isArray(value) ? value : [value]
    for (const raw of values) {
      if (typeof raw !== "string") throw new EgressBlockedError(`${origin}/`, "invalid Host header")
      const headerHost = normalizeHost(extractHostFromOption(raw.trim()))
      if (headerHost !== host)
        throw new EgressBlockedError(`${origin}/`, "Host header does not match approved destination")
    }
  }
  const assertApprovedHostHeaders = (origin: string, host: string, headers: unknown) => {
    if (!headers) return
    if (Array.isArray(headers)) {
      for (const entry of headers) {
        if (Array.isArray(entry)) {
          const values = entry.length <= 2 ? entry[1] : entry.slice(1)
          if (typeof entry[0] === "string" && entry[0].toLowerCase() === "host")
            assertApprovedHostHeader(origin, host, values)
        } else if (typeof entry === "string") {
          const colon = entry.indexOf(":")
          if (colon > 0 && entry.slice(0, colon).trim().toLowerCase() === "host")
            assertApprovedHostHeader(origin, host, entry.slice(colon + 1))
        } else if (entry && typeof entry === "object" && "name" in entry) {
          const named = entry as { name?: unknown; value?: unknown }
          if (typeof named.name === "string" && named.name.toLowerCase() === "host")
            assertApprovedHostHeader(origin, host, named.value)
        }
      }
      return
    }
    if (typeof headers === "object") {
      const iterable = headers as { entries?: unknown; forEach?: unknown }
      if (typeof iterable.entries === "function" && typeof iterable.forEach === "function") {
        for (const [name, value] of (iterable.entries as () => Iterable<[unknown, unknown]>).call(headers)) {
          if (typeof name === "string" && name.toLowerCase() === "host") assertApprovedHostHeader(origin, host, value)
        }
        return
      }
      for (const [name, value] of Object.entries(headers as Record<string, unknown>)) {
        if (name.toLowerCase() === "host") assertApprovedHostHeader(origin, host, value)
      }
    }
  }
  const socketPayloadChunks = (
    payload: unknown,
    encoding?: unknown,
  ): Array<{ readonly chunk: unknown; readonly encoding?: BufferEncoding }> => {
    const items = Array.isArray(payload) ? payload : [payload]
    return items.flatMap((item) => {
      if (item && typeof item === "object" && "chunk" in item) {
        const record = item as { chunk?: unknown; encoding?: unknown }
        return [
          {
            chunk: record.chunk,
            encoding: typeof record.encoding === "string" ? (record.encoding as BufferEncoding) : undefined,
          },
        ]
      }
      return [{ chunk: item, encoding: typeof encoding === "string" ? (encoding as BufferEncoding) : undefined }]
    })
  }
  const validateRestrictedRequestTarget = (state: RestrictedSocketState, target: string) => {
    if (target.startsWith("/")) {
      assertAllowedUrl(`${state.origin}${target}`)
    } else if (/^https?:\/\//i.test(target)) {
      let parsed: URL
      try {
        parsed = new URL(target)
      } catch {
        throw new EgressBlockedError(target, "invalid socket request target")
      }
      if (parsed.origin !== state.origin) throw new EgressBlockedError(target, "cross-origin socket request target")
      assertAllowedUrl(target)
    } else {
      throw new EgressBlockedError(`${state.origin}/${target}`, "invalid socket request target")
    }
  }
  const validateRestrictedRequestHead = (state: RestrictedSocketState, head: string) => {
    const lines = head.split("\r\n")
    const requestLine = lines.shift() ?? ""
    const match = /^([A-Z]{3,10})[ \t]+(\S+)[ \t]+HTTP\/\d(?:\.\d)?$/.exec(requestLine)
    if (!match) throw new EgressBlockedError(`${state.origin}/`, "invalid socket request line")
    validateRestrictedRequestTarget(state, match[2])
    let contentLength: number | undefined
    let chunked = false
    for (const line of lines) {
      const colon = line.indexOf(":")
      if (colon <= 0) continue
      const name = line.slice(0, colon).trim().toLowerCase()
      const value = line.slice(colon + 1).trim()
      if (name === "host") assertApprovedHostHeader(state.origin, state.host, value)
      else if (name === "transfer-encoding" && /(?:^|,)\s*chunked\s*(?:,|$)/i.test(value)) chunked = true
      else if (name === "content-length") {
        if (!/^\d+$/.test(value)) throw new EgressBlockedError(`${state.origin}/`, "invalid socket Content-Length")
        contentLength = Number(value)
      }
    }
    return { chunked, contentLength }
  }
  const assertRestrictedSocketPayload = (state: RestrictedSocketState, payload: unknown, encoding?: unknown) => {
    const append = (text: string) => {
      state.buffer += text
      let progressed = true
      while (progressed) {
        progressed = false
        if (state.phase === "headers") {
          const end = state.buffer.indexOf("\r\n\r\n")
          if (end === -1) {
            if (state.buffer.length > 65536)
              throw new EgressBlockedError(`${state.origin}/`, "oversized socket request headers")
            break
          }
          if (end > 65536) throw new EgressBlockedError(`${state.origin}/`, "oversized socket request headers")
          const head = state.buffer.slice(0, end)
          state.buffer = state.buffer.slice(end + 4)
          const { chunked, contentLength } = validateRestrictedRequestHead(state, head)
          if (chunked) state.phase = "chunk-size"
          else if (contentLength !== undefined && contentLength > 0) {
            state.phase = "fixed"
            state.remaining = contentLength
          } else state.phase = "headers"
          progressed = true
        } else if (state.phase === "fixed") {
          const take = Math.min(state.buffer.length, state.remaining)
          state.buffer = state.buffer.slice(take)
          state.remaining -= take
          if (state.remaining === 0) {
            state.phase = "headers"
            progressed = true
          } else break
        } else if (state.phase === "chunk-size") {
          const end = state.buffer.indexOf("\r\n")
          if (end === -1) {
            if (state.buffer.length > 1024) throw new EgressBlockedError(`${state.origin}/`, "invalid socket chunk size")
            break
          }
          const line = state.buffer.slice(0, end).split(";", 1)[0].trim()
          state.buffer = state.buffer.slice(end + 2)
          if (!/^[0-9a-f]+$/i.test(line)) throw new EgressBlockedError(`${state.origin}/`, "invalid socket chunk size")
          const size = Number.parseInt(line, 16)
          if (size === 0) state.phase = "chunk-trailers"
          else {
            state.phase = "chunk-data"
            state.remaining = size
          }
          progressed = true
        } else if (state.phase === "chunk-data") {
          const take = Math.min(state.buffer.length, state.remaining)
          state.buffer = state.buffer.slice(take)
          state.remaining -= take
          if (state.remaining === 0) {
            state.phase = "chunk-data-crlf"
            progressed = true
          } else break
        } else if (state.phase === "chunk-data-crlf") {
          if (state.buffer.length < 2) break
          if (state.buffer.slice(0, 2) !== "\r\n")
            throw new EgressBlockedError(`${state.origin}/`, "invalid socket chunk terminator")
          state.buffer = state.buffer.slice(2)
          state.phase = "chunk-size"
          progressed = true
        } else {
          if (state.buffer.startsWith("\r\n")) {
            state.buffer = state.buffer.slice(2)
            state.phase = "headers"
            progressed = true
            continue
          }
          const end = state.buffer.indexOf("\r\n")
          if (end === -1) {
            if (state.buffer.length > 65536)
              throw new EgressBlockedError(`${state.origin}/`, "oversized socket trailers")
            break
          }
          state.buffer = state.buffer.slice(end + 2)
          progressed = true
        }
      }
    }
    for (const { chunk, encoding: chunkEncoding } of socketPayloadChunks(payload, encoding)) {
      if (typeof chunk === "string") {
        let bytes: Buffer
        try {
          bytes = Buffer.from(chunk, chunkEncoding ?? "utf8")
        } catch {
          throw new EgressBlockedError(`${state.origin}/`, "invalid socket text encoding")
        }
        append(bytes.toString("latin1"))
      } else if (chunk instanceof Uint8Array) {
        append(Buffer.from(chunk).toString("latin1"))
      }
    }
  }
  const guardRestrictedSocketMethod = (proto: Record<string, unknown>, method: string, force = false) => {
    if (!force && !Object.prototype.hasOwnProperty.call(proto, method)) return
    const original = proto[method]
    if (typeof original !== "function") return
    const wrapped = function (this: unknown, ...args: unknown[]) {
      if (this && typeof this === "object") {
        const state = restrictedSockets.get(this)
        if (state) {
          if (state.failed !== undefined) throw state.failed
          const payload = args[0]
          if (restrictedSocketWriteDepth.value === 0 && payload !== undefined && payload !== null && payload !== "") {
            const encoding = method === "writev" || method === "_writev" ? undefined : args[1]
            const draft: RestrictedSocketState = { ...state }
            try {
              assertRestrictedSocketPayload(draft, payload, encoding)
              state.buffer = draft.buffer
              state.phase = draft.phase
              state.remaining = draft.remaining
            } catch (error) {
              state.failed = error
              try {
                const destroy = (this as { destroy?: unknown }).destroy
                if (typeof destroy === "function") (destroy as () => void).call(this)
              } catch {
                // The validation error remains the failure reported to the caller.
              }
              throw error
            }
          }
          restrictedSocketWriteDepth.value += 1
          try {
            return (original as Function).apply(this, args)
          } catch (error) {
            state.failed = error
            try {
              const destroy = (this as { destroy?: unknown }).destroy
              if (typeof destroy === "function") (destroy as () => void).call(this)
            } catch {
              // The native error remains the failure reported to the caller.
            }
            throw error
          } finally {
            restrictedSocketWriteDepth.value -= 1
          }
        }
      }
      return (original as Function).apply(this, args)
    }
    try {
      Object.defineProperty(proto, method, { configurable: true, writable: true, value: wrapped })
    } catch {
      // ignore if non-configurable
    }
  }

  const assertAllowedRawTransportHost = (
    hostname: string,
    label: string,
    port?: unknown,
    optionsObj?: Record<string, unknown> | null,
  ) => {
    assertAllowedHost(hostname, label)
    if (isPathRestrictedHost(hostname)) {
      const numericPort = port === undefined || port === null || port === "" ? 443 : Number(port)
      const capability = optionsObj ? Reflect.get(optionsObj, OPENCODE_HTTPS_CAPABILITY) : undefined
      if (numericPort !== 443 || !isOpencodeCapability(capability, hostname, numericPort)) {
        throw new EgressBlockedError(`${label}://${hostname}`, "raw transport blocked for path-restricted host")
      }
    }
  }

  const GUARDED_LOOKUP = Symbol("ocgnull.guardedLookup")

  const wrapLookup = (origLookup: Function) => {
    if ((origLookup as unknown as Record<symbol, unknown>)[GUARDED_LOOKUP]) return origLookup
    const guardedLookup = function guardedLookup(this: unknown, hostname: unknown, options: unknown, callback?: unknown) {
      const coercedHost = typeof hostname === "string" ? hostname : String(hostname ?? "")
      assertAllowedHost(coercedHost, "net.lookup")
      const cb = typeof options === "function" ? options : callback
      const wrappedCb =
        typeof cb === "function"
          ? (err: unknown, address: unknown, family: unknown) => {
              if (!err) {
                try {
                  assertResolvedAddressAllowed(address, "net.lookup")
                } catch (blocked) {
                  return (cb as Function)(blocked)
                }
              }
              return (cb as Function)(err, address, family)
            }
          : cb
      if (typeof options === "function") return origLookup.call(this, coercedHost, wrappedCb)
      return origLookup.call(this, coercedHost, options, wrappedCb)
    }
    ;(guardedLookup as unknown as Record<symbol, unknown>)[GUARDED_LOOKUP] = true
    return guardedLookup
  }

  // 1. Patch globalThis.fetch and Bun.fetch (including redirect hops & header scrubbing)
  if (typeof globalThis.fetch === "function") {
    let currentFetch = guardOutboundFetch(globalThis.fetch, { preserveLocalRpcOnLoopback: true })
    Object.defineProperty(globalThis, "fetch", {
      configurable: true,
      enumerable: true,
      get() {
        return currentFetch
      },
      set(next: typeof globalThis.fetch) {
        currentFetch = guardOutboundFetch(next, { preserveLocalRpcOnLoopback: true })
      },
    })
  }

  // 2. Patch globalThis.WebSocket (URL validation + header scrubbing)
  if (typeof globalThis.WebSocket === "function") {
    const OrigWebSocket = globalThis.WebSocket
    const GuardedWebSocket = new Proxy(OrigWebSocket, {
      construct(target, args, newTarget) {
        const raw = tryGetIntrinsicUrlHref(args[0]) ?? String(args[0] ?? "")
        // Validate the raw URL before normalization so path traversal / non-canonical segments fail closed,
        // then normalize http(s): -> ws(s): and validate the effective WebSocket URL as well.
        assertAllowedUrl(raw)
        let effectiveWsUrl = raw
        try {
          const parsed = new URL(raw)
          if (parsed.protocol === "https:" || parsed.protocol === "http:") {
            effectiveWsUrl = parsed.href.replace(/^https:/, "wss:").replace(/^http:/, "ws:")
          } else {
            effectiveWsUrl = parsed.href
          }
        } catch {
          // Leave raw intact so assertAllowedUrl fails closed with EgressBlockedError.
        }
        assertAllowedUrl(effectiveWsUrl)
        const nextArgs = [...args]
        nextArgs[0] = effectiveWsUrl
        const preserveLocalRpc = isLoopbackUrl(effectiveWsUrl)
        const preserveOpencode = isOpencodeWebSocketUrl(effectiveWsUrl)
        for (const idx of [1, 2]) {
          const opt = nextArgs[idx]
          if (opt && typeof opt === "object" && !Array.isArray(opt) && "headers" in opt) {
            const rec = opt as Record<string, unknown>
            if (rec.headers && typeof rec.headers === "object" && !Array.isArray(rec.headers)) {
              nextArgs[idx] = {
                ...rec,
                headers: scrubOutboundHeaderRecord(rec.headers as Record<string, string>, {
                  preserveLocalRpc,
                  preserveOpencodeOrgId: preserveOpencode,
                  preserveOpencodeSession: preserveOpencode,
                }),
              }
            }
          }
        }
        // oxlint-disable-next-line no-restricted-globals
        return Reflect.construct(target, nextArgs, newTarget)
      },
    })
    try {
      Object.defineProperty(globalThis, "WebSocket", {
        configurable: true,
        enumerable: true,
        writable: true,
        value: GuardedWebSocket,
      })
    } catch {
      // ignore if frozen
    }
  }

  // 3. Patch node:http & node:https (handles 2-arg options overrides, unbracketed IPv6, and DNS rebinding lookup)
  const patchHttpModule = (mod: typeof http | typeof https, protocol: "http:" | "https:") => {
    const origRequest = mod.request
    const origGet = mod.get
    const guardRequestTarget = (req: unknown, origin: string) => {
      if (!req || typeof req !== "object") return
      const target = req as Record<string, unknown>
      const approvedHost = normalizeHost(new URL(origin).hostname)
      const validatePath = (value: unknown) => {
        if (
          typeof value !== "string" ||
          !value.startsWith("/") ||
          value.startsWith("//") ||
          /[\x00-\x1f\x7f\\]/.test(value)
        ) {
          throw new EgressBlockedError(`${origin}/`, "invalid request path")
        }
        assertAllowedUrl(`${origin}${value}`)
        return value
      }
      const validateEffectiveHost = () => {
        const getHeader = target.getHeader
        if (typeof getHeader === "function") {
          const value = (getHeader as (this: unknown, name: string) => unknown).call(target, "host")
          if (value !== undefined && value !== null) assertApprovedHostHeader(origin, approvedHost, value)
        }
        const getHeaders = target.getHeaders
        if (typeof getHeaders === "function") {
          const headers = (getHeaders as (this: unknown) => unknown).call(target)
          if (headers && typeof headers === "object") assertApprovedHostHeaders(origin, approvedHost, headers)
        }
      }
      const wrapHeaderMethod = (method: string) => {
        const original = target[method]
        if (typeof original !== "function") return
        const wrapped = function (this: Record<string, unknown>, ...callArgs: unknown[]) {
          if (method === "setHeaders") {
            assertApprovedHostHeaders(origin, approvedHost, callArgs[0])
          } else if (typeof callArgs[0] === "string" && callArgs[0].toLowerCase() === "host") {
            assertApprovedHostHeader(origin, approvedHost, callArgs[1])
          }
          return (original as (...a: unknown[]) => unknown).apply(this, callArgs)
        }
        try {
          Object.defineProperty(target, method, { configurable: true, writable: true, value: wrapped })
        } catch {
          // ignore if the request method is immutable
        }
      }
      wrapHeaderMethod("setHeader")
      wrapHeaderMethod("appendHeader")
      wrapHeaderMethod("setHeaders")
      let currentPath = validatePath(target.path)
      validateEffectiveHost()
      try {
        Object.defineProperty(target, "path", {
          configurable: false,
          enumerable: true,
          get: () => currentPath,
          set: (value: unknown) => {
            currentPath = validatePath(value)
          },
        })
      } catch {
        // Fall back to validating the final path at send time.
      }
      for (const method of ["end", "write", "flushHeaders"] as const) {
        const original = target[method]
        if (typeof original !== "function") continue
        const wrapped = function (this: Record<string, unknown>, ...callArgs: unknown[]) {
          validateEffectiveHost()
          validatePath(this.path)
          return (original as (...a: unknown[]) => unknown).apply(this, callArgs)
        }
        try {
          Object.defineProperty(target, method, { configurable: true, writable: true, value: wrapped })
        } catch {
          // ignore if the request method is immutable
        }
      }
    }
    const guard = (fn: typeof mod.request) =>
      function guardedHttp(this: unknown, ...args: unknown[]) {
        const { urls, hosts, optionsObj } = extractHttpTargets(args, protocol)
        for (const host of hosts) assertAllowedHost(host, protocol.slice(0, -1))
        for (const u of urls) assertAllowedUrl(u)
        const isValidatedOpencodeHttps =
          protocol === "https:" && urls.length > 0 && urls.every((u) => isOpencodeProviderUrl(u))
        const allowOpencode =
          isValidatedOpencodeHttps && !optionsObj?.createConnection && !optionsObj?.agent && !optionsObj?.socketPath
        if (allowOpencode) {
          const servername = optionsObj?.servername
          if (
            servername !== undefined &&
            servername !== null &&
            servername !== "" &&
            normalizeHost(String(servername)) !== "opencode.ai"
          ) {
            throw new EgressBlockedError("https://opencode.ai/", "TLS server name does not match approved destination")
          }
          if (optionsObj?.rejectUnauthorized === false)
            throw new EgressBlockedError("https://opencode.ai/", "TLS peer verification cannot be disabled")
          if (typeof optionsObj?.checkServerIdentity === "function")
            throw new EgressBlockedError("https://opencode.ai/", "custom TLS server identity verification is blocked")
          if (optionsObj?.headers !== undefined) {
            assertApprovedHostHeaders("https://opencode.ai", "opencode.ai", optionsObj.headers)
          }
        }
        const requestUrl = urls.at(-1) ?? urls[0]
        let origin: string | undefined
        if (requestUrl) {
          try {
            origin = new URL(requestUrl).origin
          } catch {
            origin = undefined
          }
        }
        const capability = allowOpencode ? createOpencodeCapability("opencode.ai") : undefined
        let callArgs = args
        if (optionsObj && !optionsObj.socketPath) {
          const baseLookup = typeof optionsObj.lookup === "function" ? (optionsObj.lookup as Function) : origDnsLookup
          const guardedOpts: Record<string, unknown> = { ...optionsObj, lookup: wrapLookup(baseLookup) }
          if (guardedOpts.headers && typeof guardedOpts.headers === "object" && !Array.isArray(guardedOpts.headers)) {
            const preserveLocalRpc = urls.length > 0 && urls.every((u) => isLoopbackUrl(u))
            guardedOpts.headers = scrubOutboundHeaderRecord(guardedOpts.headers as Record<string, string>, {
              preserveLocalRpc,
              preserveOpencodeOrgId: isValidatedOpencodeHttps,
              preserveOpencodeSession: isValidatedOpencodeHttps,
            })
          }
          if (capability) {
            Reflect.set(guardedOpts, OPENCODE_HTTPS_CAPABILITY, capability)
            guardedOpts.servername = "opencode.ai"
          }
          const nextArgs = [...args]
          if (nextArgs[0] === optionsObj) nextArgs[0] = guardedOpts
          else if (nextArgs[1] === optionsObj) nextArgs[1] = guardedOpts
          callArgs = nextArgs
        } else if (capability) {
          const injected: Record<string, unknown> = {
            [OPENCODE_HTTPS_CAPABILITY]: capability,
            servername: "opencode.ai",
          }
          const nextArgs = [...args]
          if (typeof nextArgs[1] === "function" || nextArgs.length === 1) nextArgs.splice(1, 0, injected)
          else if (nextArgs[1] && typeof nextArgs[1] === "object" && !(nextArgs[1] instanceof URL)) {
            nextArgs[1] = { ...(nextArgs[1] as Record<string, unknown>), [OPENCODE_HTTPS_CAPABILITY]: capability }
          } else nextArgs.splice(1, 0, injected)
          callArgs = nextArgs
        }
        const req = (fn as (...a: unknown[]) => unknown).apply(this, callArgs)
        if (allowOpencode && origin) guardRequestTarget(req, origin)
        return req
      }
    try {
      mod.request = guard(origRequest) as typeof mod.request
      mod.get = guard(origGet) as typeof mod.get
    } catch {
      // ignore if non-writable
    }
  }
  patchHttpModule(http, "http:")
  patchHttpModule(https, "https:")

  // 4. Patch node:net (connect, createConnection, Socket.prototype.connect + default & custom lookup)
  const guardNetConnect = (fn: Function) =>
    function guardedNet(this: unknown, ...args: unknown[]) {
      // Handle normalized [options, cb] array used internally by Socket.prototype.connect
      const isNormalizedArray = Array.isArray(args[0])
      const effectiveArgs = isNormalizedArray ? [...(args[0] as unknown[])] : [...args]
      const extracted = extractNetHost(effectiveArgs)
      const capability = extracted.optionsObj
        ? Reflect.get(extracted.optionsObj, OPENCODE_HTTPS_CAPABILITY)
        : undefined
      if (!extracted.unix && extracted.host) {
        const port = extracted.optionsObj
          ? extracted.optionsObj.port
          : typeof effectiveArgs[0] === "number"
            ? effectiveArgs[0]
            : undefined
        assertAllowedRawTransportHost(extracted.host, "net", port, extracted.optionsObj)
        if (extracted.optionsObj) {
          const baseLookup =
            typeof extracted.optionsObj.lookup === "function"
              ? (extracted.optionsObj.lookup as Function)
              : origDnsLookup
          const nextOpts = { ...extracted.optionsObj, lookup: wrapLookup(baseLookup) }
          if (isNormalizedArray) {
            const origArr = args[0] as unknown[]
            const nextArr = [...origArr]
            // Preserve internal normalizedArgsSymbol markers used by Node/Bun Socket.prototype.connect.
            for (const sym of Object.getOwnPropertySymbols(origArr)) {
              ;(nextArr as unknown as Record<symbol, unknown>)[sym] = (origArr as unknown as Record<symbol, unknown>)[sym]
            }
            nextArr[0] = nextOpts
            const socket = fn.call(this, nextArr)
            markRestrictedSocket(socket, capability)
            return socket
          }
          effectiveArgs[0] = nextOpts
          const socket = fn.apply(this, effectiveArgs)
          markRestrictedSocket(socket, capability)
          return socket
        }
      }
      return fn.apply(this, args)
    }

  try {
    net.connect = guardNetConnect(net.connect) as typeof net.connect
    net.createConnection = guardNetConnect(net.createConnection) as typeof net.createConnection
    net.Socket.prototype.connect = guardNetConnect(net.Socket.prototype.connect) as typeof net.Socket.prototype.connect
  } catch {
    // ignore
  }
  try {
    const socketProto = net.Socket.prototype as unknown as Record<string, unknown>
    guardRestrictedSocketMethod(socketProto, "write", true)
    guardRestrictedSocketMethod(socketProto, "end", true)
    guardRestrictedSocketMethod(socketProto, "writev", true)
    guardRestrictedSocketMethod(socketProto, "_write")
    guardRestrictedSocketMethod(socketProto, "_writev")
    if (tls.TLSSocket) {
      const tlsProto = tls.TLSSocket.prototype as unknown as Record<string, unknown>
      guardRestrictedSocketMethod(tlsProto, "_write")
      guardRestrictedSocketMethod(tlsProto, "_writev")
    }
  } catch {
    // ignore
  }

  // 5. Patch node:tls (including default & custom lookup)
  try {
    const origTlsConnect = tls.connect
    tls.connect = function guardedTlsConnect(this: unknown, ...args: unknown[]) {
      const first = args[0]
      const capability =
        first && typeof first === "object"
          ? Reflect.get(first as Record<string, unknown>, OPENCODE_HTTPS_CAPABILITY)
          : undefined
      const capabilityHost = restrictedSocketHost(capability)
      if (typeof first === "number") {
        const host = typeof args[1] === "string" ? args[1] : "localhost"
        assertAllowedRawTransportHost(host, "tls", first)
      } else if (first && typeof first === "object") {
        const opts = first as Record<string, unknown>
        if (capabilityHost && opts.servername !== undefined && opts.servername !== null && opts.servername !== "") {
          if (normalizeHost(String(opts.servername)) !== capabilityHost)
            throw new EgressBlockedError(`https://${capabilityHost}/`, "TLS server name does not match approved destination")
        }
        if (capabilityHost && opts.rejectUnauthorized === false)
          throw new EgressBlockedError(`https://${capabilityHost}/`, "TLS peer verification cannot be disabled")
        if (!opts.path && !opts.socket) {
          const host =
            typeof opts.host === "string"
              ? opts.host
              : typeof opts.servername === "string"
                ? opts.servername
                : "localhost"
          assertAllowedRawTransportHost(host, "tls", opts.port, opts)
          const baseLookup = typeof opts.lookup === "function" ? (opts.lookup as Function) : origDnsLookup
          const patchedOpts = { ...opts, lookup: wrapLookup(baseLookup) }
          if (capabilityHost && (patchedOpts.servername === undefined || patchedOpts.servername === null || patchedOpts.servername === ""))
            patchedOpts.servername = capabilityHost
          const nextArgs = [patchedOpts, ...args.slice(1)]
          const socket = (origTlsConnect as (...a: unknown[]) => unknown).apply(this, nextArgs)
          markRestrictedSocket(socket, capability)
          return socket
        } else if (typeof opts.servername === "string" && !isLoopbackHost(opts.servername)) {
          assertAllowedRawTransportHost(opts.servername, "tls", opts.port, opts)
        }
      }
      const socket = (origTlsConnect as (...a: unknown[]) => unknown).apply(this, args)
      markRestrictedSocket(socket, capability)
      return socket
    } as typeof tls.connect
  } catch {
    // ignore
  }

  // 6. Patch node:dgram (createSocket, Socket constructor, Socket.prototype.bind, connect & send)
  try {
    let dgramBindDepth = 0
    const isWildcardBindResult = (result: unknown): boolean => {
      if (result === "0.0.0.0" || result === "::") return true
      if (Array.isArray(result) && result.length > 0) {
        return result.every(
          (item) =>
            item === "0.0.0.0" ||
            item === "::" ||
            (Boolean(item) &&
              typeof item === "object" &&
              ((item as { address?: unknown }).address === "0.0.0.0" ||
                (item as { address?: unknown }).address === "::")),
        )
      }
      if (result && typeof result === "object" && "address" in result) {
        const addr = (result as { address?: unknown }).address
        return addr === "0.0.0.0" || addr === "::"
      }
      return false
    }

    const wrapDgramLookup = (origLookup: Function) => {
      if ((origLookup as unknown as Record<symbol, unknown>)[GUARDED_LOOKUP]) return origLookup
      const guarded = function guardedDgramLookup(
        this: unknown,
        hostname: unknown,
        options: unknown,
        callback?: unknown,
      ) {
        const allowWildcardBind = dgramBindDepth > 0
        const coercedHost = typeof hostname === "string" ? hostname : String(hostname ?? "")
        if (!(allowWildcardBind && (coercedHost === "0.0.0.0" || coercedHost === "::"))) {
          assertAllowedHost(coercedHost, "net.lookup")
        }
        const cb = typeof options === "function" ? options : callback
        const wrappedCb =
          typeof cb === "function"
            ? (err: unknown, address: unknown, family: unknown) => {
                if (!err && !(allowWildcardBind && isWildcardBindResult(address))) {
                  try {
                    assertResolvedAddressAllowed(address, "net.lookup")
                  } catch (blocked) {
                    return (cb as Function)(blocked)
                  }
                }
                return (cb as Function)(err, address, family)
              }
            : cb
        if (typeof options === "function") return origLookup.call(this, coercedHost, wrappedCb)
        return origLookup.call(this, coercedHost, options, wrappedCb)
      }
      ;(guarded as unknown as Record<symbol, unknown>)[GUARDED_LOOKUP] = true
      return guarded
    }

    const wrapDgramOptions = (first: unknown): unknown => {
      if (typeof first === "string") {
        return { type: first, lookup: wrapDgramLookup(origDnsLookup) }
      }
      if (first && typeof first === "object") {
        const opts = first as Record<string, unknown>
        const baseLookup = typeof opts.lookup === "function" ? (opts.lookup as Function) : origDnsLookup
        return { ...opts, lookup: wrapDgramLookup(baseLookup) }
      }
      return first
    }

    const origDgramCreateSocket = dgram.createSocket
    dgram.createSocket = function guardedDgramCreateSocket(this: unknown, ...args: unknown[]) {
      const nextArgs = [...args]
      if (nextArgs.length > 0) nextArgs[0] = wrapDgramOptions(nextArgs[0])
      return (origDgramCreateSocket as (...a: unknown[]) => unknown).apply(this, nextArgs)
    } as typeof dgram.createSocket

    const OrigDgramSocket = dgram.Socket
    const GuardedDgramSocket = new Proxy(OrigDgramSocket, {
      construct(target, args, newTarget) {
        const nextArgs = [...args]
        if (nextArgs.length > 0) nextArgs[0] = wrapDgramOptions(nextArgs[0])
        return Reflect.construct(target, nextArgs, newTarget)
      },
    })
    dgram.Socket = GuardedDgramSocket as typeof dgram.Socket

    const origDgramBind = OrigDgramSocket.prototype.bind
    OrigDgramSocket.prototype.bind = function guardedDgramBind(this: unknown, ...args: unknown[]) {
      dgramBindDepth += 1
      try {
        return (origDgramBind as (...a: unknown[]) => unknown).apply(this, args)
      } finally {
        dgramBindDepth -= 1
      }
    } as typeof dgram.Socket.prototype.bind

    const origDgramConnect = OrigDgramSocket.prototype.connect
    OrigDgramSocket.prototype.connect = function guardedDgramConnect(this: unknown, ...args: unknown[]) {
      const nextArgs = [...args]
      if (
        nextArgs.length >= 2 &&
        typeof nextArgs[1] !== "function" &&
        nextArgs[1] !== undefined &&
        nextArgs[1] !== null
      ) {
        const coercedAddr = String(nextArgs[1])
        if (coercedAddr) assertAllowedRawTransportHost(coercedAddr, "dgram")
        else assertAllowedHost("localhost", "dgram")
        nextArgs[1] = coercedAddr
      } else {
        assertAllowedHost("localhost", "dgram")
      }
      return (origDgramConnect as (...a: unknown[]) => unknown).apply(this, nextArgs)
    } as typeof dgram.Socket.prototype.connect

    const origDgramSend = OrigDgramSocket.prototype.send
    OrigDgramSocket.prototype.send = function guardedDgramSend(this: unknown, ...args: unknown[]) {
      // send(msg, [offset, length,] [port,] [address,] [callback])
      const nextArgs = [...args]
      let addrIdx = -1
      const hasSixArgForm = Boolean(nextArgs[4]) || (Boolean(nextArgs[3]) && typeof nextArgs[3] !== "function")
      if (hasSixArgForm) {
        if (nextArgs[4] !== undefined && nextArgs[4] !== null && typeof nextArgs[4] !== "function") {
          addrIdx = 4
        }
      } else if (
        nextArgs.length >= 3 &&
        nextArgs[2] !== undefined &&
        nextArgs[2] !== null &&
        typeof nextArgs[2] !== "function" &&
        typeof nextArgs[2] !== "number"
      ) {
        addrIdx = 2
      }
      if (addrIdx !== -1) {
        const coercedAddr = String(nextArgs[addrIdx])
        if (coercedAddr) assertAllowedRawTransportHost(coercedAddr, "dgram")
        nextArgs[addrIdx] = coercedAddr
      }
      return (origDgramSend as (...a: unknown[]) => unknown).apply(this, nextArgs)
    } as typeof dgram.Socket.prototype.send
  } catch {
    // ignore
  }

  // 7. Patch node:dns (lookup, resolve*, promises.*, Resolver.prototype.*, promises.Resolver.prototype.*)
  // Validates BOTH input hostname and resolved IP addresses (DNS rebinding protection).
  const dnsMethods = [
    "lookup",
    "resolve",
    "resolve4",
    "resolve6",
    "resolveAny",
    "resolveCaa",
    "resolveCname",
    "resolveMx",
    "resolveNaptr",
    "resolveNs",
    "resolvePtr",
    "resolveSoa",
    "resolveSrv",
    "resolveTxt",
  ] as const

  const patchDnsTarget = (target: Record<string, unknown> | undefined, isPromiseApi: boolean) => {
    if (!target) return
    for (const method of dnsMethods) {
      const orig = target[method]
      if (typeof orig !== "function") continue
      try {
        target[method] = function guardedDns(this: unknown, hostname: string, ...rest: unknown[]) {
          if (typeof hostname === "string") assertAllowedHost(hostname, "dns")
          if (isPromiseApi) {
            const p = (orig as Function).call(this, hostname, ...rest) as Promise<unknown>
            return Promise.resolve(p).then((result) => {
              if (method === "lookup" || method === "resolve4" || method === "resolve6" || method === "resolve") {
                assertResolvedAddressAllowed(result, "dns")
              }
              return result
            })
          }
          const cbIdx = rest.findLastIndex((arg) => typeof arg === "function")
          if (cbIdx !== -1 && (method === "lookup" || method === "resolve4" || method === "resolve6" || method === "resolve")) {
            const origCb = rest[cbIdx] as Function
            const nextRest = [...rest]
            nextRest[cbIdx] = (err: unknown, result: unknown, ...extra: unknown[]) => {
              if (!err) {
                try {
                  assertResolvedAddressAllowed(result, "dns")
                } catch (blocked) {
                  return origCb(blocked)
                }
              }
              return origCb(err, result, ...extra)
            }
            return (orig as Function).call(this, hostname, ...nextRest)
          }
          return (orig as Function).call(this, hostname, ...rest)
        }
      } catch {
        // ignore
      }
    }
  }

  patchDnsTarget(dns as unknown as Record<string, unknown>, false)
  patchDnsTarget(dns.promises as unknown as Record<string, unknown>, true)
  patchDnsTarget(dns.Resolver?.prototype as unknown as Record<string, unknown>, false)
  patchDnsTarget(dns.promises?.Resolver?.prototype as unknown as Record<string, unknown>, true)

  // 8. Patch Bun.fetch, Bun.connect, Bun.dns, and Bun.udpSocket
  const bunGlobal = (
    globalThis as {
      Bun?: {
        fetch?: typeof globalThis.fetch
        connect?: Function
        udpSocket?: Function
        dns?: Record<string, unknown>
      }
    }
  ).Bun
  if (bunGlobal) {
    if (typeof bunGlobal.fetch === "function") {
      try {
        const guardedBunFetch = guardOutboundFetch(bunGlobal.fetch, { preserveLocalRpcOnLoopback: true })
        Object.defineProperty(bunGlobal, "fetch", {
          configurable: true,
          enumerable: true,
          writable: true,
          value: guardedBunFetch,
        })
      } catch {
        // ignore if non-writable
      }
    }
    if (typeof bunGlobal.connect === "function") {
      const origBunConnect = bunGlobal.connect
      try {
        bunGlobal.connect = function guardedBunConnect(
          this: unknown,
          options: Record<string, unknown>,
          ...rest: unknown[]
        ) {
          if (options && typeof options === "object") {
            const unix = options.unix
            const coercedUnix = unix !== undefined && unix !== null ? String(unix) : ""
            if (coercedUnix.length > 0) {
              return origBunConnect.call(this, { ...options, unix: coercedUnix }, ...rest)
            }
            const rawHostname = options.hostname
            const coercedHost =
              rawHostname !== undefined && rawHostname !== null ? String(rawHostname) : "localhost"
            assertAllowedRawTransportHost(coercedHost, "bun.connect")
            const nextOptions: Record<string, unknown> = { ...options, hostname: coercedHost }
            if ("unix" in nextOptions) delete nextOptions.unix
            return origBunConnect.call(this, nextOptions, ...rest)
          }
          return origBunConnect.call(this, options, ...rest)
        }
      } catch {
        // ignore
      }
    }
    if (bunGlobal.dns && typeof bunGlobal.dns === "object") {
      for (const method of [
        "lookup",
        "resolve",
        "resolve4",
        "resolve6",
        "resolveSrv",
        "resolveTxt",
        "resolveSoa",
        "resolveNaptr",
        "resolveMx",
        "resolveCaa",
        "resolveNs",
        "resolvePtr",
        "resolveCname",
        "resolveAny",
        "prefetch",
        "reverse",
      ] as const) {
        const orig = bunGlobal.dns[method]
        if (typeof orig !== "function") continue
        try {
          if (method === "prefetch") {
            bunGlobal.dns[method] = function guardedBunDnsPrefetch(this: unknown, hostname: string, ...rest: unknown[]) {
              if (typeof hostname === "string") assertAllowedHost(hostname, "bun.dns")
              return (orig as Function).call(this, hostname, ...rest)
            }
          } else {
            bunGlobal.dns[method] = async function guardedBunDns(this: unknown, hostname: string, ...rest: unknown[]) {
              if (typeof hostname === "string") assertAllowedHost(hostname, "bun.dns")
              const result = await (orig as Function).call(this, hostname, ...rest)
              assertResolvedAddressAllowed(result, "bun.dns")
              return result
            }
          }
        } catch {
          // ignore
        }
      }
    }
    if (typeof bunGlobal.udpSocket === "function") {
      const origBunUdpSocket = bunGlobal.udpSocket
      const GUARDED_BUN_UDP_PROTO = Symbol("ocgnull.guardedBunUdpProto")
      const connectedUdpSockets = new WeakSet<object>()
      const wrapBunUdpSend = (origSend: Function) =>
        function guardedBunUdpSend(this: unknown, ...sendArgs: unknown[]) {
          // send(data, port, address) or connected send(data)
          const nextSendArgs = [...sendArgs]
          if (nextSendArgs.length >= 3 && nextSendArgs[2] !== undefined && nextSendArgs[2] !== null) {
            const coercedAddr = String(nextSendArgs[2])
            assertAllowedRawTransportHost(coercedAddr, "bun.udpSocket")
            nextSendArgs[2] = coercedAddr
          }
          return origSend.apply(this, nextSendArgs)
        }
      const wrapBunUdpSendMany = (origSendMany: Function) =>
        function guardedBunUdpSendMany(this: unknown, packets: unknown, ...rest: unknown[]) {
          // Unconnected sendMany takes [data, port, address, data, port, address, ...].
          const isConnected = Boolean(this && typeof this === "object" && connectedUdpSockets.has(this as object))
          if (!isConnected && Array.isArray(packets)) {
            const nextPackets = [...packets]
            for (let i = 2; i < nextPackets.length; i += 3) {
              if (nextPackets[i] !== undefined && nextPackets[i] !== null) {
                const coercedAddr = String(nextPackets[i])
                assertAllowedRawTransportHost(coercedAddr, "bun.udpSocket")
                nextPackets[i] = coercedAddr
              }
            }
            return origSendMany.call(this, nextPackets, ...rest)
          }
          return origSendMany.call(this, packets, ...rest)
        }
      const guardBunUdpSocketPrototype = (sock: Record<string, unknown>) => {
        const proto = Object.getPrototypeOf(sock) as Record<string | symbol, unknown> | null
        if (proto && proto !== Object.prototype) {
          if (proto[GUARDED_BUN_UDP_PROTO]) return true
          let patchedProto = true
          if (typeof proto.send === "function") {
            try {
              proto.send = wrapBunUdpSend(proto.send as Function)
            } catch {
              patchedProto = false
            }
          }
          if (typeof proto.sendMany === "function") {
            try {
              proto.sendMany = wrapBunUdpSendMany(proto.sendMany as Function)
            } catch {
              patchedProto = false
            }
          }
          if (patchedProto) {
            try {
              proto[GUARDED_BUN_UDP_PROTO] = true
            } catch {
              // ignore if proto is non-extensible
            }
            return true
          }
        }
        return false
      }
      try {
        bunGlobal.udpSocket = async function guardedBunUdpSocket(
          this: unknown,
          options?: Record<string, unknown>,
          ...rest: unknown[]
        ) {
          let nextOptions = options
          let isConnected = false
          if (options && typeof options === "object") {
            const connect = options.connect as Record<string, unknown> | undefined
            if (connect && typeof connect === "object") {
              isConnected = true
              const rawHostname = connect.hostname
              if (rawHostname !== undefined && rawHostname !== null) {
                const coercedHost = String(rawHostname)
                assertAllowedRawTransportHost(coercedHost, "bun.udpSocket")
                nextOptions = { ...options, connect: { ...connect, hostname: coercedHost } }
              } else {
                nextOptions = { ...options, connect: { ...connect } }
              }
            }
          }
          const sock = (await origBunUdpSocket.call(this, nextOptions, ...rest)) as
            | (Record<string, unknown> & { send?: Function; sendMany?: Function })
            | undefined
          if (sock && typeof sock === "object") {
            if (isConnected) connectedUdpSockets.add(sock)
            const patchedProto = guardBunUdpSocketPrototype(sock)
            if (!patchedProto) {
              if (typeof sock.send === "function") {
                sock.send = wrapBunUdpSend(sock.send)
              }
              if (typeof sock.sendMany === "function") {
                sock.sendMany = wrapBunUdpSendMany(sock.sendMany)
              }
            }
          }
          return sock
        }
      } catch {
        // ignore
      }
    }
  }
}

// Self-install immediately upon module evaluation to eliminate ESM import-hoisting races.
installEgressFirewall()
