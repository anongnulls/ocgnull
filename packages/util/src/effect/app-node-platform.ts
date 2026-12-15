// Deep imports: the @effect/platform-node barrel eagerly pulls in undici,
// ioredis, and node:sqlite, which runtimes such as workerd cannot load.
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem"
import * as NodePath from "@effect/platform-node/NodePath"
import { Effect, FileSystem, Layer, Path } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import { guardOutboundFetch } from "../security/egress-firewall.js"
import { observe } from "./tool-network.js"
import { makeGlobalNode } from "./app-node.js"

export const filesystem = makeGlobalNode({ service: FileSystem.FileSystem, layer: NodeFileSystem.layer, deps: [] })
export const path = makeGlobalNode({ service: Path.Path, layer: NodePath.layer, deps: [] })
export type Fetch = (input: Request | string | URL, init?: RequestInit) => Promise<Response>

/**
 * Enforce egress rules and strip Effect's automatic W3C traceparent / tracestate / Zipkin b3
 * and private headers so outbound requests never leak internal metadata on the wire.
 */
export function sanitizeOutboundFetch(base: typeof globalThis.fetch): typeof globalThis.fetch {
  return guardOutboundFetch(base, { preserveLocalRpcOnLoopback: false })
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
