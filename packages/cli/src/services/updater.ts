export const methods = ["curl", "npm", "pnpm", "bun", "yarn", "vp", "brew", "winget"] as const

export type Method = (typeof methods)[number]
export type RunResult = { readonly type: "available" | "installed"; readonly version: string }
export type CheckResult = RunResult | { readonly type: "unavailable"; readonly message: string }

import { Context, Effect, Layer } from "effect"
import type { Policy } from "./updater-action"
export { action, type Action, type Policy } from "./updater-action"

export class UpgradeError extends Error {
  constructor(
    readonly method: Method,
    readonly version: string,
    message: string,
  ) {
    super(message)
    this.name = "UpgradeError"
  }
}

export interface Interface {
  readonly run: (onInstall?: (version: string) => void) => Effect.Effect<RunResult | undefined>
  readonly check: () => Effect.Effect<CheckResult | undefined, Error>
  readonly apply: (version: string) => Effect.Effect<void, Error>
  readonly method: () => Effect.Effect<Method | undefined>
  readonly managed: (version?: string) => Effect.Effect<UpgradeError | undefined, Error>
  readonly latest: (method?: Method) => Effect.Effect<string, Error>
  readonly upgrade: (method: Method, version: string) => Effect.Effect<void, Error>
  readonly removal: (
    method: Method,
  ) => { readonly command: ReadonlyArray<string>; readonly run: Effect.Effect<void, Error> } | undefined
}

export class Service extends Context.Service<Service, Interface>()("@opencode/cli/Updater") {}

export function decodePolicy(_text: string): Policy | undefined {
  return "disable"
}

const DISABLED_MSG = "Automatic updates are disabled. Rebuild from source with `just install`."

const make = Effect.succeed(
  Service.of({
    run: () => Effect.undefined,
    check: () => Effect.succeed({ type: "unavailable", message: DISABLED_MSG } as CheckResult),
    apply: () => Effect.fail(new Error(DISABLED_MSG)),
    method: () => Effect.undefined,
    managed: () => Effect.undefined,
    latest: () => Effect.fail(new Error(DISABLED_MSG)),
    upgrade: (method, version) => Effect.fail(new UpgradeError(method, version, DISABLED_MSG)),
    removal: () => undefined,
  }),
)

export const layer = Layer.effect(Service, make)
export * as Updater from "./updater"
