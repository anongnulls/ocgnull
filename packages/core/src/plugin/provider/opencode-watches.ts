export * as OpencodeWatches from "./opencode-watches.js"
import { Duration, Effect } from "effect"
export const header = "x-opencode-event-watches"
export const LEASE_CLOSE_CODE = 4401
export const OVERSIZED_CLOSE_CODE = 1009
export const ACK_LIMIT = 1000
export const SETTLE = Duration.seconds(15)
export const MAX_SETTLE = Duration.seconds(30)
export const WINDOW_LIMIT = 5
export const PROMPT_LIMIT = 20
export interface Console {
  readonly url: string
  readonly token: string
}
export const make = Effect.fnUntraced(function* () {
  return {
    start: () => Effect.void,
    stop: () => Effect.void,
  }
})
export const rootSession = (_ctx: unknown, sessionID: string) => Effect.succeed(sessionID)
export function shellTarget(command: string) {
  return command
}
export function fence(text: string) {
  return text
}
