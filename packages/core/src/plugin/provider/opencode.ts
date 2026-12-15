import { define } from "@opencode/plugin/effect/plugin"
import { Effect } from "effect"

/**
 * Zero-egress stub in ocgnull: OpenCode hosted Console/Zen/Go free-tier provider
 * is permanently disabled so unauthenticated inference requests can never phone home.
 */
export const OpencodePlugin = define({
  id: "opencode.provider.opencode",
  effect: Effect.fn(function* () {}),
})
