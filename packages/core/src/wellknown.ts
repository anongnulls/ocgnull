export * as WellKnown from "./wellknown.js"

import { Integration } from "@opencode/schema/integration"
import { Context, Effect, Layer, Schema } from "effect"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Bus } from "./bus.js"

export interface Auth extends Schema.Schema.Type<typeof Auth> {}
export const Auth = Schema.Struct({
  command: Schema.Array(Schema.String),
  env: Schema.String,
}).annotate({ identifier: "WellKnown.Auth" })

export interface RemoteConfig extends Schema.Schema.Type<typeof RemoteConfig> {}
export const RemoteConfig = Schema.Struct({
  url: Schema.String,
  headers: Schema.optional(Schema.Record(Schema.String, Schema.String)),
}).annotate({ identifier: "WellKnown.RemoteConfig" })

export interface Config extends Schema.Schema.Type<typeof Config> {}
export const Config = Schema.Record(Schema.String, Schema.Json).annotate({ identifier: "WellKnown.Config" })

export interface Manifest extends Schema.Schema.Type<typeof Manifest> {}
export const Manifest = Schema.Struct({
  auth: Schema.optional(Auth),
  config: Schema.optional(Schema.NullOr(Config)),
  remote_config: Schema.optional(RemoteConfig),
}).annotate({ identifier: "WellKnown.Manifest" })

export interface ResolveInput {
  readonly origin: string
  readonly variables?: Readonly<Record<string, string>>
}

export interface Entry {
  readonly origin: string
  readonly integrationID: Integration.ID
  readonly manifest: Manifest
}

export interface Interface {
  readonly entries: () => Effect.Effect<readonly Entry[], Error>
  readonly snapshot: () => readonly Entry[]
  readonly refresh: () => Effect.Effect<boolean, Error>
  readonly add: (origin: string) => Effect.Effect<Entry, Error>
  readonly remove: (origin: string) => Effect.Effect<void>
  readonly resolve: (entry: Entry, variables: Readonly<Record<string, string>>) => Effect.Effect<Config[], Error>
  readonly cached: (origin: string) => Effect.Effect<Config[]>
  readonly clearCached: (origin: string) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/WellKnown") {}

export const Event = {
  Updated: Bus.ephemeral({ type: "wellknown.updated", schema: {} }),
}

const DISABLED = "Remote .well-known config discovery is permanently disabled in ocgnull."

export const inspect = Effect.fn("WellKnown.inspect")(function* (_origin: string): Effect.fn.Return<Manifest, Error> {
  return yield* Effect.fail(new Error(DISABLED))
})

export const resolve = Effect.fn("WellKnown.resolve")(function* (_input: ResolveInput): Effect.fn.Return<Config[], Error> {
  return yield* Effect.fail(new Error(DISABLED))
})

const layer = Layer.succeed(
  Service,
  Service.of({
    entries: () => Effect.succeed([]),
    snapshot: () => [],
    refresh: () => Effect.succeed(false),
    add: () => Effect.fail(new Error(DISABLED)),
    remove: () => Effect.void,
    resolve: () => Effect.succeed([]),
    cached: () => Effect.succeed([]),
    clearCached: () => Effect.void,
  }),
)

export const node = makeGlobalNode({ service: Service, layer, deps: [] })
