export * as Voice from "./voice.js"

import { Secret, type AIError } from "@opencode/ai/effect"
import {
  Realtime,
  type RealtimeSession,
  type RealtimeTransport,
  type RealtimeTransportInput,
  type RealtimeTransportType,
} from "@opencode/ai/experimental"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Context, Effect, Layer, Schema } from "effect"
import { HttpClient } from "effect/http"
import { AIHttpClient, aiHttpClient } from "./effect/app-node-platform.js"
import { Integration } from "./integration.js"
import { Model } from "./model.js"
import { ModelsDev } from "./models-dev.js"

export interface ModelInfo {
  readonly model: string
  readonly name: string
  readonly engine: string
  readonly provider: string
  readonly transports: readonly RealtimeTransportType[]
  readonly available: boolean
}

export interface Models {
  readonly models: readonly ModelInfo[]
  readonly default?: string
}

export interface SessionInput {
  readonly model: string
  readonly session?: RealtimeSession
  readonly transport: RealtimeTransportInput
}

export class InvalidRequestError extends Schema.TaggedError<InvalidRequestError>()("Voice.InvalidRequestError", {
  message: Schema.String,
}) {}

export class UnavailableError extends Schema.TaggedError<UnavailableError>()("Voice.UnavailableError", {
  message: Schema.String,
  service: Schema.optional(Schema.String),
}) {}

export type Error = InvalidRequestError | UnavailableError

export interface Interface {
  readonly models: () => Effect.Effect<Models>
  readonly session: (input: SessionInput) => Effect.Effect<RealtimeTransport, Error>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Voice") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const http = yield* AIHttpClient
    const integrations = yield* Integration.Service
    const modelService = yield* Model.Service
    const modelsDev = yield* ModelsDev.Service

    // Integration lists the active credential first, then newer stored credentials, then non-empty env vars.
    const findConnection = (provider: string) =>
      integrations
        .get(Integration.ID.make(provider))
        .pipe(Effect.map((info) => info?.connections.find((item) => item.type === "env" || item.method === "key")))

    // Each engine uses its own provider. Without a key, show its catalog entries as unavailable.
    const offered = Effect.fnUntraced(function* () {
      const catalog = yield* modelsDev.get()
      const realtime = yield* modelService.available(["realtime"])
      const lists = yield* Effect.forEach(Realtime.engines, (engine) =>
        findConnection(engine.provider).pipe(
          Effect.map((connection) => {
            const provider = engine.provider
            const voices = (catalog.find((item) => item.info.id === provider)?.voices ?? []).filter(
              (voice) => voice.api === engine.api,
            )
            const offer = (info: { readonly model: string; readonly name: string }, model?: Model.Info) => ({
              engine,
              connection,
              model,
              info: { ...info, engine: engine.id, provider, transports: engine.transports, available: !!connection },
            })
            if (!connection)
              return voices
                .toSorted((a, b) => b.releaseDate.localeCompare(a.releaseDate))
                .map((voice) => offer({ model: voice.id, name: voice.name }))
            return realtime
              .filter((model) => model.providerID === provider && voices.some((voice) => voice.id === model.modelID))
              .map((model) => offer({ model: model.id, name: model.name }, model))
          }),
        ),
      )
      return lists.flat()
    })

    const models = Effect.fn("Voice.models")(function* () {
      const list = (yield* offered()).map((item) => item.info)
      const first = list.find((item) => item.available)?.model
      return first ? { models: list, default: first } : { models: list }
    })

    const session = Effect.fn("Voice.session")(function* (input: SessionInput) {
      const list = yield* offered()
      const offer = list.find((item) => item.info.model === input.model)
      if (!offer)
        return yield* new InvalidRequestError({
          message: `Unsupported voice model: ${input.model}. This server lists ${list.map((item) => item.info.model).join(", ") || "none"}.`,
        })

      const { engine, connection } = offer
      const credential = connection
        ? yield* integrations.connection
            .resolve(connection)
            .pipe(
              Effect.mapError((error) => new UnavailableError({ service: engine.provider, message: error.message })),
            )
        : undefined
      if (credential?.type !== "key")
        return yield* new UnavailableError({
          service: engine.provider,
          message: missingKeyMessage[engine.provider],
        })

      return yield* Realtime.connect({
        engine,
        model: offer.model?.modelID ?? input.model,
        session: input.session,
        transport: input.transport,
        apiKey: Secret.make(credential.key),
      }).pipe(
        Effect.provideService(HttpClient.HttpClient, http),
        Effect.mapError(
          (error: AIError): Error =>
            REJECTED.has(error.reason._tag)
              ? new InvalidRequestError({ message: error.message })
              : new UnavailableError({ message: error.message, service: engine.provider }),
        ),
      )
    })

    return Service.of({ models, session })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [Integration.node, Model.node, ModelsDev.node, aiHttpClient],
})

const missingKeyMessage = {
  openai:
    "Voice needs an OpenAI API key on the server (a stored key or OPENAI_API_KEY). ChatGPT sign-in can't start voice sessions.",
  xai: "Voice needs an xAI API key on the server (a stored key or XAI_API_KEY).",
  google:
    "Voice needs a Google API key on the server (a stored key, GEMINI_API_KEY, GOOGLE_GENERATIVE_AI_API_KEY, or GOOGLE_API_KEY).",
} as const

// The provider or the route rejected the request itself, rather than failing to serve it.
const REJECTED = new Set<AIError["reason"]["_tag"]>([
  "InvalidRequest",
  "ContextOverflow",
  "PayloadTooLarge",
  "MediaLimit",
  "InvalidReasoning",
  "Unsupported",
])
