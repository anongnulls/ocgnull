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

export const BANNED_HOST_SUFFIXES: readonly string[] = [
  "opencode.ai",
  "opncd.ai",
  "models.dev",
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
    super(`[ERR_OCGNULL_EGRESS_BLOCKED] Outbound request blocked (${reason}): ${url}`)
    this.name = "EgressBlockedError"
    this.url = url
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

function extractMappedIpv4(ipv6: string): [number, number, number, number] | undefined {
  // Match ::ffff:a.b.c.d or ::ffff:xxxx:yyyy (including expanded 0:0:0:0:0:ffff:...)
  const dotted = /^(?:(?:0{1,4}:){5}|::)ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/i.exec(ipv6)
  if (dotted) return parseStrictIpv4Octets(dotted[1]!)
  const hex = /^(?:(?:0{1,4}:){5}|::)ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(ipv6)
  if (hex) {
    const hi = Number.parseInt(hex[1]!, 16)
    const lo = Number.parseInt(hex[2]!, 16)
    return [(hi >>> 8) & 255, hi & 255, (lo >>> 8) & 255, lo & 255]
  }
  return undefined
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
  if (h.startsWith("fd00:ec2:") || h.startsWith("fd00:0ec2:")) return true
  const mapped = extractMappedIpv4(h)
  if (mapped && isImdsOctets(mapped)) return true
  const ipv4 = parseFlexibleIpv4Octets(h)
  if (ipv4 && isImdsOctets(ipv4)) return true
  return false
}

export function isLoopbackHost(hostname: string): boolean {
  const raw = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "")
  if (!raw) return false
  if (raw === "localhost" || raw === "::1" || raw === "0:0:0:0:0:0:0:1") return true
  const octets = parseStrictIpv4Octets(raw)
  if (octets && octets[0] === 127) return true
  const mapped = extractMappedIpv4(raw)
  if (mapped && mapped[0] === 127) return true
  return false
}

export function isBannedHost(hostname: string): boolean {
  const h = normalizeHost(hostname)
  if (!h) return false
  return BANNED_HOST_SUFFIXES.some((suffix) => h === suffix || h.endsWith(`.${suffix}`))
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
    .map((s) => normalizeHost(s))
    .filter(Boolean)
}

export function checkHostAllowed(hostname: string): { allowed: true } | { allowed: false; reason: string } {
  const h = normalizeHost(hostname)
  if (!h) return { allowed: false, reason: "empty hostname" }
  if (isImdsHost(h)) {
    return { allowed: false, reason: `blocked cloud metadata host ${h}` }
  }
  if (isLoopbackHost(hostname)) {
    return { allowed: true }
  }
  if (isBannedHost(h)) {
    return { allowed: false, reason: `banned host ${h}` }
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

function extractHttpTarget(args: unknown[], defaultProtocol: "http:" | "https:"): string | { host: string } | undefined {
  const first = args[0]
  if (typeof first === "string") return first
  if (first instanceof URL) return first.href
  if (first && typeof first === "object") {
    const opts = first as Record<string, unknown>
    if (opts.socketPath) return undefined // Unix domain socket
    const host = (opts.hostname ?? opts.host) as string | undefined
    if (!host) return { host: "localhost" }
    const cleanHost = host.includes(":") && !host.startsWith("[") ? host.split(":")[0]! : host
    const path = typeof opts.path === "string" ? opts.path : "/"
    const port = opts.port ? `:${opts.port}` : ""
    const protocol = typeof opts.protocol === "string" ? opts.protocol : defaultProtocol
    return `${protocol}//${cleanHost}${port}${path.startsWith("/") ? path : `/${path}`}`
  }
  return undefined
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
    if (typeof opts.path === "string" || typeof opts.fd === "number") return { unix: true }
    const host = typeof opts.host === "string" ? opts.host : typeof opts.hostname === "string" ? opts.hostname : "localhost"
    return { host, optionsObj: opts }
  }
  return {}
}

let installed = false

export function installEgressFirewall(): void {
  if (installed) return
  installed = true

  // 1. Patch globalThis.fetch (including redirect hop verification)
  if (typeof globalThis.fetch === "function") {
    const wrapFetch = (orig: typeof globalThis.fetch): typeof globalThis.fetch => {
      const guarded = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : typeof input === "object" && input !== null && "url" in input
                ? String(input.url)
                : ""
        if (url) assertAllowedUrl(url)

        const requestedRedirect =
          init?.redirect ?? (typeof input === "object" && input !== null && "redirect" in input ? input.redirect : undefined)
        if (requestedRedirect === "manual" || requestedRedirect === "error") {
          return orig(input, init)
        }

        // Intercept 3xx redirects so every hop is checked by assertAllowedUrl.
        let currentInput: Parameters<typeof fetch>[0] = input
        let currentInit: Parameters<typeof fetch>[1] = init ? { ...init, redirect: "manual" } : { redirect: "manual" }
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
          const prevMethod: string = (currentInit?.method ?? (currentInput instanceof Request ? currentInput.method : "GET")).toUpperCase()
          const nextMethod: string =
            response.status === 303 || ((response.status === 301 || response.status === 302) && prevMethod === "POST")
              ? "GET"
              : prevMethod
          currentUrl = nextUrl
          currentInput = nextUrl
          const nextHeaders = new Headers(currentInit?.headers ?? (input instanceof Request ? input.headers : undefined))
          if (new URL(nextUrl).origin !== (url ? new URL(url).origin : "")) {
            nextHeaders.delete("authorization")
            nextHeaders.delete("cookie")
          }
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

    let currentFetch = wrapFetch(globalThis.fetch)
    Object.defineProperty(globalThis, "fetch", {
      configurable: true,
      enumerable: true,
      get() {
        return currentFetch
      },
      set(next: typeof globalThis.fetch) {
        currentFetch = wrapFetch(next)
      },
    })
  }

  // 2. Patch globalThis.WebSocket
  if (typeof globalThis.WebSocket === "function") {
    const OrigWebSocket = globalThis.WebSocket
    const GuardedWebSocket = new Proxy(OrigWebSocket, {
      construct(target, args, newTarget) {
        const raw = args[0] instanceof URL ? args[0].href : String(args[0] ?? "")
        assertAllowedUrl(raw)
        // oxlint-disable-next-line no-restricted-globals
        return Reflect.construct(target, args, newTarget)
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

  // 3. Patch node:http & node:https
  const patchHttpModule = (mod: typeof http | typeof https, protocol: "http:" | "https:") => {
    const origRequest = mod.request
    const origGet = mod.get
    const guard = (fn: typeof mod.request) =>
      function guardedHttp(this: unknown, ...args: unknown[]) {
        const target = extractHttpTarget(args, protocol)
        if (typeof target === "string") assertAllowedUrl(target)
        else if (target?.host) assertAllowedHost(target.host, protocol.slice(0, -1))
        return (fn as (...a: unknown[]) => unknown).apply(this, args)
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

  // 4. Patch node:net (connect, createConnection, Socket.prototype.connect + custom lookup)
  const wrapLookup = (origLookup: Function) =>
    function guardedLookup(this: unknown, hostname: string, options: unknown, callback?: unknown) {
      assertAllowedHost(hostname, "net.lookup")
      const cb = typeof options === "function" ? options : callback
      const wrappedCb =
        typeof cb === "function"
          ? (err: unknown, address: unknown, family: unknown) => {
              if (!err) {
                if (Array.isArray(address)) {
                  for (const entry of address) {
                    if (entry && typeof entry === "object" && "address" in entry) {
                      assertAllowedHost(String((entry as { address: string }).address), "net.lookup")
                    }
                  }
                } else if (typeof address === "string") {
                  assertAllowedHost(address, "net.lookup")
                }
              }
              return (cb as Function)(err, address, family)
            }
          : cb
      if (typeof options === "function") return origLookup.call(this, hostname, wrappedCb)
      return origLookup.call(this, hostname, options, wrappedCb)
    }

  const guardNetConnect = (fn: Function) =>
    function guardedNet(this: unknown, ...args: unknown[]) {
      // Handle normalized [options, cb] array used internally by Socket.prototype.connect
      const effectiveArgs = Array.isArray(args[0]) ? (args[0] as unknown[]) : args
      const extracted = extractNetHost(effectiveArgs)
      if (!extracted.unix && extracted.host) {
        assertAllowedHost(extracted.host, "net")
        if (extracted.optionsObj && typeof extracted.optionsObj.lookup === "function") {
          extracted.optionsObj.lookup = wrapLookup(extracted.optionsObj.lookup as Function)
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

  // 5. Patch node:tls
  try {
    const origTlsConnect = tls.connect
    tls.connect = function guardedTlsConnect(this: unknown, ...args: unknown[]) {
      const first = args[0]
      if (typeof first === "number") {
        const host = typeof args[1] === "string" ? args[1] : "localhost"
        assertAllowedHost(host, "tls")
      } else if (first && typeof first === "object") {
        const opts = first as Record<string, unknown>
        if (!opts.path && !opts.socket) {
          const host =
            typeof opts.host === "string"
              ? opts.host
              : typeof opts.servername === "string"
                ? opts.servername
                : "localhost"
          assertAllowedHost(host, "tls")
        } else if (typeof opts.servername === "string" && !isLoopbackHost(opts.servername)) {
          assertAllowedHost(opts.servername, "tls")
        }
      }
      return (origTlsConnect as (...a: unknown[]) => unknown).apply(this, args)
    } as typeof tls.connect
  } catch {
    // ignore
  }

  // 6. Patch node:dgram (Socket.prototype.connect & send)
  try {
    const origDgramConnect = dgram.Socket.prototype.connect
    dgram.Socket.prototype.connect = function guardedDgramConnect(this: unknown, ...args: unknown[]) {
      const addr = typeof args[1] === "string" ? args[1] : "localhost"
      assertAllowedHost(addr, "dgram")
      return (origDgramConnect as (...a: unknown[]) => unknown).apply(this, args)
    } as typeof dgram.Socket.prototype.connect

    const origDgramSend = dgram.Socket.prototype.send
    dgram.Socket.prototype.send = function guardedDgramSend(this: unknown, ...args: unknown[]) {
      // send(msg, [offset, length,] [port,] [address,] [callback])
      let address: string | undefined
      if (typeof args[1] === "number" && typeof args[2] === "number" && typeof args[3] === "number") {
        if (typeof args[4] === "string") address = args[4]
      } else if (typeof args[1] === "number") {
        if (typeof args[2] === "string") address = args[2]
      }
      if (address) assertAllowedHost(address, "dgram")
      return (origDgramSend as (...a: unknown[]) => unknown).apply(this, args)
    } as typeof dgram.Socket.prototype.send
  } catch {
    // ignore
  }

  // 7. Patch node:dns (lookup, resolve*, promises.*, Resolver.prototype.*, promises.Resolver.prototype.*)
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

  const patchDnsTarget = (target: Record<string, unknown> | undefined) => {
    if (!target) return
    for (const method of dnsMethods) {
      const orig = target[method]
      if (typeof orig !== "function") continue
      try {
        target[method] = function guardedDns(this: unknown, hostname: string, ...rest: unknown[]) {
          if (typeof hostname === "string") assertAllowedHost(hostname, "dns")
          return (orig as Function).call(this, hostname, ...rest)
        }
      } catch {
        // ignore
      }
    }
  }

  patchDnsTarget(dns as unknown as Record<string, unknown>)
  patchDnsTarget(dns.promises as unknown as Record<string, unknown>)
  patchDnsTarget(dns.Resolver?.prototype as unknown as Record<string, unknown>)
  patchDnsTarget(dns.promises?.Resolver?.prototype as unknown as Record<string, unknown>)

  // 8. Patch Bun.connect
  const bunGlobal = (globalThis as { Bun?: { connect?: Function } }).Bun
  if (bunGlobal && typeof bunGlobal.connect === "function") {
    const origBunConnect = bunGlobal.connect
    try {
      bunGlobal.connect = function guardedBunConnect(this: unknown, options: Record<string, unknown>, ...rest: unknown[]) {
        if (options && typeof options === "object" && !options.unix) {
          const host = typeof options.hostname === "string" ? options.hostname : "localhost"
          assertAllowedHost(host, "bun.connect")
        }
        return origBunConnect.call(this, options, ...rest)
      }
    } catch {
      // ignore
    }
  }
}

// Self-install immediately upon module evaluation to eliminate ESM import-hoisting races.
installEgressFirewall()
