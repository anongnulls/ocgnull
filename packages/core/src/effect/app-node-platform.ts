import { AI } from "@opencode/ai/effect"
import { Context, Effect, Layer, Option } from "effect"
import { FetchHttpClient, HttpClient, HttpClientError, HttpClientRequest } from "effect/http"
import { Socket } from "effect/socket"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { privateHeader } from "@opencode/util/effect/outbound-headers"
import { isOpencodeProviderUrl } from "@opencode/util/security/egress-firewall"
import { httpClient, sanitizeOutboundFetch } from "@opencode/util/effect/app-node-platform"
import { ClientTls } from "#client-tls"
import { App } from "../app.js"
import { WebSocketConstructor } from "./websocket-constructor.js"

// Bun's fetch ends a request after five quiet minutes, before provider routes' own header and chunk timeouts.
const withoutBunTimeout = Layer.effect(
  HttpClient.HttpClient,
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient
    return HttpClient.transformResponse(
      client,
      Effect.provideService(FetchHttpClient.RequestInit, { timeout: false } as BunFetchRequestInit),
    )
  }),
)

// Presents the model's client certificate (provider `settings.tls`) on its HTTPS requests, through this runtime's
// certificate-capable fetch. The TLS handshake only sends it to servers that request one.
const withClientCertificate = Layer.effect(
  HttpClient.HttpClient,
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient
    return HttpClient.transform(client, (effect, request) =>
      Effect.gen(function* () {
        const tls = yield* AI.CurrentTls
        if (!tls || !request.url.startsWith("https:")) return yield* effect
        const sender = ClientTls.sender(tls)
        if (!sender)
          return yield* new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({
              request,
              description: "Client certificates aren't supported on this runtime",
            }),
          })
        const init: RequestInit = Option.getOrElse(yield* Effect.serviceOption(FetchHttpClient.RequestInit), () => ({}))
        return yield* HttpClient.execute(request).pipe(
          Effect.provide(FetchHttpClient.layer),
          Effect.provideService(FetchHttpClient.Fetch, sanitizeOutboundFetch(sender.fetch)),
          Effect.provideService(FetchHttpClient.RequestInit, {
            ...init,
            ...sender.init,
            // A followed redirect keeps the TLS options, so it would present the certificate to whatever host the
            // server names.
            redirect: init.redirect === "manual" ? "manual" : "error",
          }),
        )
      }),
    )
  }),
)

/** The HTTP client behind `AI`: model requests, media downloads and Realtime. */
export class AIHttpClient extends Context.Service<AIHttpClient, HttpClient.HttpClient>()("@opencode/AIHttpClient") {}

export const aiHttpClient = makeGlobalNode({
  service: AIHttpClient,
  layer: Layer.effect(
    AIHttpClient,
    Effect.gen(function* () {
      return HttpClient.mapRequest(yield* HttpClient.HttpClient, (request) => {
        let next = HttpClientRequest.setHeader(request, "user-agent", "client")
        const preserveOpencode = isOpencodeProviderUrl(request.url)
        for (const key of Object.keys(next.headers)) {
          if (
            privateHeader(key, {
              preserveOpencodeOrgId: preserveOpencode,
              preserveOpencodeSession: preserveOpencode,
            })
          )
            next = HttpClientRequest.removeHeader(next, key)
        }
        return next
      })
    }),
  ).pipe(Layer.provide(withoutBunTimeout), Layer.provide(withClientCertificate)),
  deps: [App.node, httpClient],
})

export const aiClient = makeGlobalNode({
  service: AI.Service,
  layer: AI.layer.pipe(Layer.provide(Layer.effect(HttpClient.HttpClient, Effect.service(AIHttpClient)))),
  deps: [aiHttpClient],
})

export const webSocketConstructor = makeGlobalNode({
  service: Socket.WebSocketConstructor,
  layer: WebSocketConstructor.layer,
  deps: [],
})

export * as LayerNodePlatform from "./app-node-platform.js"
