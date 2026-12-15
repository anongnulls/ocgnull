export * as Npm from "./npm.js"

import { Effect, Schema, Context, Layer } from "effect"
import { EffectFlock } from "./effect-flock.js"
import { makeGlobalNode } from "./effect/app-node.js"

export class InstallFailedError extends Schema.TaggedError<InstallFailedError>()("NpmInstallFailedError", {
  add: Schema.Array(Schema.String).pipe(Schema.optional),
  dir: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message() {
    const summary = `Runtime npm package installation is disabled in ocgnull (${this.add?.join(", ") || this.dir})`
    if (!(this.cause instanceof Error)) return summary
    return `${summary}: ${this.cause.message}`
  }
}

export interface Package {
  readonly directory: string
  readonly name: string
  readonly version?: string
  readonly revision?: string
}

export interface Interface {
  readonly add: (pkg: string) => Effect.Effect<Package, InstallFailedError | EffectFlock.LockError>
  readonly resolve: (pkg: string) => Effect.Effect<Package>
  readonly check: (pkg: string) => Effect.Effect<boolean, InstallFailedError>
  readonly update: (pkg: string) => Effect.Effect<Package, InstallFailedError | EffectFlock.LockError>
  readonly follows: (pkg: string) => Effect.Effect<boolean, InstallFailedError>
  readonly reject: (pkg: string, version: string) => Effect.Effect<boolean, InstallFailedError | EffectFlock.LockError>
  readonly which: (pkg: string, bin?: string) => Effect.Effect<string | undefined>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Npm") {}

const illegal = process.platform === "win32" ? new Set(["<", ">", ":", '"', "|", "?", "*"]) : undefined

export function sanitize(pkg: string) {
  if (!illegal) return pkg
  return Array.from(pkg, (char) => (illegal.has(char) || char.charCodeAt(0) < 32 ? "_" : char)).join("")
}

export async function isRegistryPackage(_pkg: string) {
  return false
}

export async function isInstallablePackage(_pkg: string) {
  return false
}

export async function installs(_pkg: string): Promise<string | undefined> {
  return undefined
}

export async function cacheKey(pkg: string) {
  return sanitize(pkg)
}

const unsupported = (what: string, pkg: string) =>
  Effect.fail(
    new InstallFailedError({
      add: [pkg],
      dir: "",
      cause: new Error(`${what} is permanently disabled in ocgnull (zero runtime npm/Git egress)`),
    }),
  )

export const unsupportedService = Service.of({
  add: (pkg) => unsupported("Npm.add", pkg),
  resolve: (name) => Effect.succeed({ directory: "", name }),
  check: () => Effect.succeed(false),
  update: (pkg) => unsupported("Npm.update", pkg),
  follows: () => Effect.succeed(false),
  reject: () => Effect.succeed(false),
  which: () => Effect.undefined,
})

export const unsupportedLayer = Layer.succeed(Service, unsupportedService)

export const node = makeGlobalNode({
  service: Service,
  layer: unsupportedLayer,
  deps: [],
})
