export * as RequestSite from "./request-site"

import { Effect } from "effect"
import { HttpMiddleware, HttpServerRequest, HttpServerResponse } from "effect/http"
import { hasMachineFileTicketURL } from "@opencode/protocol/groups/machine"
import { isPairingConnectURL } from "@opencode/protocol/groups/server"
import { type CorsOptions, isAllowedHostHeader, isAllowedRequestOrigin } from "./cors"

// Artifact pages render in sandboxed frames, so their own requests come from an opaque origin.
const ARTIFACT_VIEW = /^\/api\/experimental\/artifacts\/[^/]+\/view(\/|$)/
const SAFE_MEDIA_DEST = new Set(["image", "audio", "video"])

/**
 * Enforces strict loopback Host header validation (defeating DNS rebinding) and blocks
 * cross-site / same-site browser requests to API and cookie-authenticated routes unless
 * originating from an explicitly allowed origin.
 */
export function rejected(request: HttpServerRequest.HttpServerRequest, options?: CorsOptions) {
  const host = request.headers.host
  const site = request.headers["sec-fetch-site"]
  const origin = request.headers.origin
  const read = request.method === "GET" || request.method === "HEAD"
  if (!read && request.headers.cookie && origin === undefined) return true
  const cross = site === "cross-site" || site === "same-site"
  if (site !== undefined && !cross && site !== "same-origin" && site !== "none") return true
  if (options?.loopbackHostOnly) {
    if (!isAllowedHostHeader(host, options)) return true
    if (!cross && origin === undefined) return false
    if (read && !request.headers.cookie && (origin === undefined || origin === "null")) {
      // Sandboxed previews have opaque origins. Limit cross-site reads to the
      // preview route and media with an explicit, path-bound file ticket.
      if (ARTIFACT_VIEW.test(requestPathname(request.url))) return false
      const url = URL.parse(request.url, "http://localhost")
      if (url && hasMachineFileTicketURL(url) && SAFE_MEDIA_DEST.has(request.headers["sec-fetch-dest"])) return false
      if (url && isPairingConnectURL(url) && request.headers["sec-fetch-mode"] === "navigate") return false
    }
    if (cross && (origin === undefined || request.headers["sec-fetch-mode"] === "navigate")) return true
    return !isAllowedRequestOrigin(origin, host, options)
  }
  // A supplied Origin must pass independently of optional Fetch Metadata.
  const pathname = requestPathname(request.url).toLowerCase()
  if (read && !request.headers.cookie && (origin === undefined || origin === "null") && ARTIFACT_VIEW.test(pathname))
    return false
  if (origin !== undefined) {
    // Web Request adapters have the full destination, even when Host is absent.
    const target = request.source instanceof Request ? new URL(request.source.url) : undefined
    const sameHost = target ? (origin === target.origin ? target.host : undefined) : host
    if (!isAllowedRequestOrigin(origin, sameHost, options)) return true
  }
  if (!cross || (pathname !== "/api" && !pathname.startsWith("/api/"))) return false
  if (request.headers["sec-fetch-mode"] === "navigate") return true
  if (origin !== undefined) return false
  return (
    !read ||
    !!request.headers.cookie ||
    request.headers["sec-fetch-mode"] !== "no-cors" ||
    !SAFE_MEDIA_DEST.has(request.headers["sec-fetch-dest"])
  )
}

function requestPathname(url: string) {
  const withoutOrigin = url.startsWith("/") ? url : url.replace(/^[^/]*\/\/[^/]*/, "")
  const raw = withoutOrigin.split(/[?;#]/, 1)[0]
  try {
    return decodeURI(raw).replace(/\/+/g, "/")
  } catch {
    return raw.replace(/\/+/g, "/")
  }
}

export const middleware = (options?: CorsOptions) =>
  HttpMiddleware.make((app) =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest
      if (!rejected(request, options)) return yield* app
      const hostRejected =
        options?.loopbackHostOnly && !isAllowedHostHeader(request.headers.host, options)
      return HttpServerResponse.jsonUnsafe(
        {
          _tag: "ForbiddenError",
          message: hostRejected ? "Invalid Host header for loopback server" : "Cross-site requests to the API are not allowed",
        },
        { status: 403 },
      )
    }),
  )
