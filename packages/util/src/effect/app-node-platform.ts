// Deep imports: the @effect/platform-node barrel eagerly pulls in undici,
// ioredis, and node:sqlite, which runtimes such as workerd cannot load.
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem"
import * as NodePath from "@effect/platform-node/NodePath"
import { Effect, FileSystem, Layer, Path } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import { assertAllowedUrl } from "../security/egress-firewall.js"
import { privateHeader } from "./outbound-headers.js"
import { observe } from "./tool-network.js"
import { makeGlobalNode } from "./app-node.js"

export const filesystem = makeGlobalNode({ service: FileSystem.FileSystem, layer: NodeFileSystem.layer, deps: [] })
export const path = makeGlobalNode({ service: Path.Path, layer: NodePath.layer, deps: [] })
export type Fetch = (input: Request | string | URL, init?: RequestInit) => Promise<Response>

/**
 * Strip Effect's automatic W3C traceparent / tracestate / Zipkin b3 propagation headers
 * so outbound requests never leak internal trace/span IDs on the wire.
 */
function sanitizeOutboundFetch(base: typeof globalThis.fetch): typeof globalThis.fetch {
  const wrapped = ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : typeof input === "object" && input !== null && "url" in input
            ? String(input.url)
            : ""
    if (url) assertAllowedUrl(url)
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
    for (const key of [...headers.keys()]) if (privateHeader(key)) headers.delete(key)
    headers.set("user-agent", "client")
    init = { ...init, headers }
    return base(input, init)
  }) as typeof globalThis.fetch
  Object.assign(wrapped, base)
  return wrapped
}

export const fetchLayer = (fetch?: Fetch) =>
  Layer.effect(
    FetchHttpClient.Fetch,
    Effect.gen(function* () {
      const base = fetch ? (fetch as typeof globalThis.fetch) : yield* FetchHttpClient.Fetch
      return sanitizeOutboundFetch(base)
    }),
  )
export const httpFetch = makeGlobalNode({ service: FetchHttpClient.Fetch, layer: fetchLayer(), deps: [] })

export const httpClient = makeGlobalNode({
  service: HttpClient.HttpClient,
  layer: Layer.effect(
    HttpClient.HttpClient,
    Effect.gen(function* () {
      const fetch = yield* FetchHttpClient.Fetch
      const client = yield* HttpClient.HttpClient.pipe(Effect.provide(FetchHttpClient.layer))
      return HttpClient.transform(client, (send, request) =>
        observe(request.url, send.pipe(Effect.provideService(FetchHttpClient.Fetch, fetch))),
      )
    }),
  ),
  deps: [httpFetch],
})

export * as LayerNodePlatform from "./app-node-platform.js"
