export * as RemoteTunnel from "./remote-tunnel"

import { Effect } from "effect"

/**
 * Zero-egress stub: external tunnel relays are permanently removed in ocgnull.
 */
export const run = Effect.fnUntraced(function* (input: {
  readonly route: string
  readonly target: string
  readonly onURL: (url: string | undefined) => void
}) {
  input.onURL(undefined)
})

export const ensure = Effect.fnUntraced(function* (): Effect.fn.Return<string, Error> {
  return yield* Effect.fail(new Error("Remote access tunnels are permanently disabled in ocgnull."))
})

export const hostname = Effect.fnUntraced(function* (_route: string): Effect.fn.Return<string | undefined> {
  return undefined
})
