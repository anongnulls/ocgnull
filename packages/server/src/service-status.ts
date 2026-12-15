export * as Status from "./service-status"

import { Effect, Latch, Ref } from "effect"

export type State =
  | { readonly type: "starting" }
  | { readonly type: "ready" }
  | { readonly type: "stopping" }
  | { readonly type: "failed" }

export interface Interface {
  readonly current: Effect.Effect<State>
  readonly initialized: Effect.Effect<State>
  readonly ready: Effect.Effect<void>
  readonly fail: Effect.Effect<void>
  readonly beginStopping: Effect.Effect<void>
}

export const make = Effect.fnUntraced(function* (options: { readonly initial?: State } = {}) {
  const current = yield* Ref.make(options.initial ?? ({ type: "starting" } satisfies State))
  const initialized = yield* Latch.make((yield* Ref.get(current)).type !== "starting")
  const transition = (change: Effect.Effect<void>) =>
    change.pipe(Effect.andThen(initialized.open), Effect.asVoid, Effect.uninterruptible)
  const beginStopping = Ref.update(current, (status) =>
    status.type === "stopping" ? status : ({ type: "stopping" } satisfies State),
  )

  return {
    current: Ref.get(current),
    initialized: initialized.await.pipe(Effect.andThen(Ref.get(current))),
    ready: transition(Ref.update(current, (status) => (status.type === "starting" ? ({ type: "ready" } satisfies State) : status))),
    fail: transition(Ref.update(current, (status) => (status.type === "starting" ? ({ type: "failed" } satisfies State) : status))),
    beginStopping: transition(beginStopping),
  } satisfies Interface
})
