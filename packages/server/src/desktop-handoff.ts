import { Option } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import { randomBytes } from "node:crypto"
import { ServerAuth } from "./auth"
import { isLoopbackHostname } from "./cors"

export const DESKTOP_TICKET_HEADER = "x-desktop-ticket"
const headers = { "cache-control": "no-store", "referrer-policy": "no-referrer" }

function localPeer(request: HttpServerRequest.HttpServerRequest) {
  const peer = Option.getOrUndefined(request.remoteAddress)
  const host = request.headers.host
  const url = host && URL.parse(`http://${host}`)
  return (
    (peer === "127.0.0.1" || peer === "::1" || peer === "::ffff:127.0.0.1") &&
    !!url &&
    isLoopbackHostname(url.hostname) &&
    (request.headers.origin === undefined || request.headers.origin === url.origin)
  )
}

export function desktopSession(request: HttpServerRequest.HttpServerRequest, config: ServerAuth.Info, token: string) {
  if (!localPeer(request)) return false
  const expected = ServerAuth.desktopCookie(config, request.headers.host)
  return expected !== undefined && ServerAuth.equalSecret(token, expected)
}

/** The native client knows the boot password. The renderer receives only a one-use ticket. */
export function desktopHandoff(config: ServerAuth.Info) {
  let ticket: { code: string; host: string; expires: number } | undefined
  const denied = () => HttpServerResponse.empty({ status: 401, headers })
  return (request: HttpServerRequest.HttpServerRequest) => {
    if (request.url !== "/auth/desktop" && request.url !== "/auth/desktop/connect") return
    if (!localPeer(request) || Option.isNone(config.password) || !config.password.value) return denied()
    const host = request.headers.host
    if (request.method === "POST" && request.url === "/auth/desktop") {
      const basic = Buffer.from(`${config.username}:${config.password.value}`).toString("base64")
      if (!ServerAuth.equalSecret(request.headers.authorization ?? "", `Basic ${basic}`)) return denied()
      ticket = { code: randomBytes(64).toString("base64url"), host, expires: Date.now() + 30_000 }
      return HttpServerResponse.jsonUnsafe({ code: ticket.code }, { headers })
    }
    if (
      request.method !== "GET" ||
      request.url !== "/auth/desktop/connect" ||
      !ticket ||
      ticket.host !== host ||
      ticket.expires <= Date.now() ||
      !ServerAuth.equalSecret(request.headers[DESKTOP_TICKET_HEADER] ?? "", ticket.code)
    )
      return denied()
    ticket = undefined
    const cookie = ServerAuth.desktopCookie(config, host)
    if (!cookie) return denied()
    return HttpServerResponse.redirect("/", { status: 303, headers }).pipe(
      HttpServerResponse.setCookieUnsafe(ServerAuth.sessionCookieName(host), cookie, {
        path: "/",
        httpOnly: true,
        sameSite: "strict",
      }),
    )
  }
}
