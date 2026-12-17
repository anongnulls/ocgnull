export * as ConsoleAccess from "./console-access.js"

import { Effect, Option, type Schema } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse, type HttpMethod } from "effect/http"
import { isLoopbackHost } from "@opencode/util/security/egress-firewall"
import type { Credential } from "./credential.js"

export const defaultServer = "https://opencode.ai/console"

/** The OpenCode Console a credential signed in to. */
export function server(value: Credential.Value) {
  return typeof value.metadata?.server === "string" ? value.metadata.server : defaultServer
}

/**
 * Validates and normalizes an OpenCode Console server URL before sending credentials.
 * Requires HTTPS for all non-loopback hosts; permits HTTP strictly for loopback test servers.
 */
export function normalizeServer(input: unknown) {
  return Effect.try({
    try: () => {
      if (typeof input !== "string") throw new Error("expected string")
      const url = new URL(input)
      if (url.username !== "" || url.password !== "") throw new Error("userinfo is not allowed")
      if (url.protocol === "https:") {
        return `${url.origin}${url.pathname.replace(/\/+$/, "")}`
      }
      if (url.protocol === "http:" && isLoopbackHost(url.hostname)) {
        return `${url.origin}${url.pathname.replace(/\/+$/, "")}`
      }
      throw new Error("expected HTTPS (HTTP is only permitted for loopback)")
    },
    catch: (cause) =>
      new Error(`Invalid OpenCode server URL: ${cause instanceof Error ? cause.message : String(cause)}`),
  })
}

export function validatedServer(value: Credential.Value) {
  return normalizeServer(server(value))
}

/** Authenticates a Console request as the credential's member, in the workspace the sign-in chose. */
export function headers(value: Credential.Key | Credential.OAuth): Record<string, string> {
  const orgID = value.metadata?.orgID
  return {
    authorization: `Bearer ${value.type === "oauth" ? value.access : value.key}`,
    ...(typeof orgID === "string" ? { "x-org-id": orgID } : {}),
  }
}

/**
 * Sends one request to Console, scoped so a response whose body is never read (404, errors) is released by the
 * caller's scope instead of a GC-time abort.
 */
export function request(
  http: HttpClient.HttpClient,
  input: {
    readonly url: string
    readonly headers: Record<string, string>
    readonly method?: HttpMethod.HttpMethod
    /** A `Uint8Array` uploads as bytes, anything else as JSON. */
    readonly body?: Uint8Array | object
  },
) {
  const base = HttpClientRequest.make(input.method ?? "GET")(input.url).pipe(
    HttpClientRequest.acceptJson,
    HttpClientRequest.setHeaders(input.headers),
  )
  const body = input.body
  return HttpClient.withScope(http).execute(
    body === undefined
      ? base
      : body instanceof Uint8Array
        ? HttpClientRequest.bodyUint8Array(base, body, "application/octet-stream")
        : HttpClientRequest.bodyJsonUnsafe(base, body),
  )
}

/** The refusal Console answered with, when it sent a readable one. */
export function problem<S extends Schema.Constraint>(response: HttpClientResponse.HttpClientResponse, schema: S) {
  return HttpClientResponse.schemaBodyJson(schema)(response).pipe(Effect.option, Effect.map(Option.getOrUndefined))
}
