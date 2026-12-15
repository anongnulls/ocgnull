export * as BrowserTunnelGateway from "./browser-tunnel.js"

import type { Location } from "@opencode/schema/location"
import type { Session } from "@opencode/schema/session"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Context, Effect, Layer } from "effect"

export interface ConsumeInput {
  readonly ticket: string
  readonly location: Location.Ref
  readonly sessionID: Session.ID
  readonly connectionID: string
  readonly protocol: number
}

export interface Interface {
  readonly issueTicket: (binding: unknown) => Effect.Effect<unknown, Error>
  readonly consumeTicket: (input: ConsumeInput) => Effect.Effect<undefined>
  readonly revokeAttachment: (sessionID: Session.ID, connectionID: string, generation: number) => Effect.Effect<void>
  readonly addReservedLocalPort: (port: number) => Effect.Effect<void>
  readonly removeReservedLocalPort: (port: number) => Effect.Effect<void>
  readonly reservedLocalPorts: () => ReadonlySet<number>
  readonly hostForLocation: (enabled: Effect.Effect<boolean>) => unknown
}

export class Service extends Context.Service<Service, Interface>()("@opencode/BrowserTunnelGateway") {}

const disabled = Service.of({
  issueTicket: () => Effect.fail(new Error("Browser streaming is unavailable.")),
  consumeTicket: () => Effect.undefined,
  revokeAttachment: () => Effect.void,
  addReservedLocalPort: () => Effect.void,
  removeReservedLocalPort: () => Effect.void,
  reservedLocalPorts: () => new Set<number>(),
  hostForLocation: () => ({}),
})

export const make = () => Effect.succeed(disabled)
export const layer = Layer.succeed(Service, disabled)
export const node = makeGlobalNode({ service: Service, layer, deps: [] })
