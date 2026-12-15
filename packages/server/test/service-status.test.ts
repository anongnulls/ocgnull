import { expect } from "bun:test"
import { Effect, Fiber } from "effect"
import { it } from "../../core/test/lib/effect"
import { Status } from "../src/service-status"

it.effect("moves from starting to ready", () =>
  Effect.gen(function* () {
    const status = yield* Status.make()
    expect(yield* status.current).toEqual({ type: "starting" })
    const pending = yield* status.initialized.pipe(Effect.forkChild({ startImmediately: true }))
    expect(pending.pollUnsafe()).toBeUndefined()
    yield* status.ready
    expect(yield* status.current).toEqual({ type: "ready" })
    expect(yield* Fiber.join(pending)).toEqual({ type: "ready" })
  }),
)

it.effect("keeps a startup failure until shutdown", () =>
  Effect.gen(function* () {
    const status = yield* Status.make()
    yield* status.fail
    expect(yield* status.initialized).toEqual({ type: "failed" })
    yield* status.ready
    yield* status.fail
    expect(yield* status.current).toEqual({ type: "failed" })
  }),
)

it.effect("keeps stopping after shutdown begins", () =>
  Effect.gen(function* () {
    const status = yield* Status.make()

    yield* status.beginStopping
    expect(yield* status.initialized).toEqual({ type: "stopping" })
    expect(yield* status.current).toEqual({ type: "stopping" })
    yield* status.beginStopping
    expect(yield* status.current).toEqual({ type: "stopping" })
  }),
)
