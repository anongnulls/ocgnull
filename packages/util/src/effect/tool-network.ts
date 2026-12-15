import { Context, Effect } from "effect"
import { httpOrigin, type ToolNetwork } from "../tool-network.js"

/** One observation per tool call. Nested tools contribute to their caller's result. */
export class Observation {
  readonly attempted = new Set<string>()
  readonly responded = new Set<string>()
  unknown = false

  summary(): ToolNetwork | undefined {
    if (!this.attempted.size && !this.responded.size && !this.unknown) return
    return {
      attempted: [...this.attempted].filter((origin) => !this.responded.has(origin)),
      responded: [...this.responded],
      unknown: this.unknown,
    }
  }
}

export const Current = Context.Reference<Observation | undefined>("ToolNetwork.Current", {
  defaultValue: () => undefined,
})

/** Record a request only after the permission check, and a response even on HTTP errors. */
export const observe = <A, E, R>(url: string, send: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const activity = yield* Current
    const origin = activity && httpOrigin(url)
    if (!activity || !origin) return yield* send
    activity.attempted.add(origin)
    const result = yield* send
    activity.responded.add(origin)
    return result
  })
