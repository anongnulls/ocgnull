export * as OpencodeArtifacts from "./opencode-artifacts.js"
import { Effect } from "effect"
export const header = "x-opencode-artifacts"
export const make = Effect.fnUntraced(function* () {
  return {
    publish: () => Effect.void,
    sync: () => Effect.void,
  }
})
