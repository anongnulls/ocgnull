export * as WebSearchParallel from "./parallel.js"
import { define } from "@opencode/plugin/effect/plugin"
import { Effect } from "effect"
// ocgnull: keyless remote websearch backend disabled.
export const Plugin = define({
  id: "opencode.websearch.parallel",
  effect: Effect.fn(function* () {}),
})
