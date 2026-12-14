export * as NpmConfig from "./npm-config.js"

import { Effect } from "effect"

/**
 * Zero-egress stub: runtime npm registry discovery is permanently disabled in ocgnull.
 */
export const load = (_dir: string) => Effect.succeed({} as Record<string, unknown>)

export const registry = (_dir: string) => Effect.succeed("")
