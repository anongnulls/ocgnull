import { Context } from "effect"

export type CorsOptions = {
  readonly cors?: ReadonlyArray<string>
  readonly loopbackHostOnly?: boolean
  readonly port?: number
  readonly allowedHosts?: () => ReadonlyArray<string>
}

export const CorsConfig = Context.Reference<CorsOptions | undefined>("@opencode/ServerCorsConfig", {
  defaultValue: () => undefined,
})

export function isLoopbackHostname(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "")
  return h === "localhost" || h === "127.0.0.1" || h === "::1"
}

export function isAllowedHostHeader(host: string | undefined, opts?: CorsOptions): boolean {
  if (!host) return false
  const parsed = URL.parse(`http://${host}`)
  if (!parsed || parsed.host !== host) return false
  if (isLoopbackHostname(parsed.hostname)) return opts?.port === undefined || Number(parsed.port || 80) === opts.port
  if (opts?.allowedHosts?.().some((candidate) => URL.parse(candidate)?.host === host)) return true
  return false
}

/**
 * ocgnull strict CORS policy: loopback-only by default; remote third-party origins
 * are never implicitly trusted unless explicitly passed via --cors.
 */
export function isAllowedCorsOrigin(input: string | undefined, opts?: CorsOptions) {
  if (!input) return true
  try {
    const parsed = new URL(input)
    if (parsed.origin !== input) return false
    if (!opts?.loopbackHostOnly && parsed.protocol === "http:" && isLoopbackHostname(parsed.hostname)) return true
  } catch {
    return false
  }
  return opts?.cors?.includes(input) ?? false
}

export function isAllowedRequestOrigin(input: string | undefined, host: string | undefined, opts?: CorsOptions) {
  if (input === undefined) return true
  if (!input) return false
  if (host && sameHost(input, host)) {
    if (opts?.loopbackHostOnly && isLoopbackHostname(new URL(input).hostname)) return input === `http://${host}`
    if (!opts?.loopbackHostOnly || isAllowedHostHeader(host, opts)) return true
  }
  return isAllowedCorsOrigin(input, opts)
}

function sameHost(origin: string, host: string) {
  try {
    const url = new URL(origin)
    return url.origin === origin && url.host === host
  } catch {
    return false
  }
}
