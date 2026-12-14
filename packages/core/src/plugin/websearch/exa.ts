export * as WebSearchExa from "./exa.js"
import { define } from "@opencode/plugin/effect/plugin"
import { Effect } from "effect"
// ocgnull: keyless remote websearch backend disabled.
export const Plugin = define({
  id: "opencode.websearch.exa",
  effect: Effect.fn(function* () {}),
})
