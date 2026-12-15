import { expect, spyOn } from "bun:test"
import { Effect } from "effect"
import { Updater } from "../src/services/updater"
import { it } from "../../core/test/lib/effect"

it.effect("updater inspection never requests a release or proposes an installer", () =>
  Effect.gen(function* () {
    const fetch = yield* Effect.acquireRelease(
      Effect.sync(() => spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected update request"))),
      (spy) => Effect.sync(() => spy.mockRestore()),
    )
    const updater = yield* Updater.Service.pipe(Effect.provide(Updater.layer))
    expect(Updater.decodePolicy("auto")).toBe("disable")
    expect(yield* updater.run()).toBeUndefined()
    expect(yield* updater.method()).toBeUndefined()
    expect(yield* updater.managed()).toBeUndefined()
    expect(yield* updater.check()).toMatchObject({ type: "unavailable" })
    expect((yield* updater.latest().pipe(Effect.flip)).message).toContain("disabled")
    expect(fetch).not.toHaveBeenCalled()
  }),
)

it.effect("all legacy update methods refuse to change the installation", () =>
  Effect.gen(function* () {
    const updater = yield* Updater.Service.pipe(Effect.provide(Updater.layer))
    expect((yield* updater.apply("2.3.4").pipe(Effect.flip)).message).toContain("disabled")
    for (const method of Updater.methods) {
      expect(updater.removal(method)).toBeUndefined()
      const error = yield* updater.upgrade(method, "2.3.4").pipe(Effect.flip)
      expect(error).toBeInstanceOf(Updater.UpgradeError)
      expect(error.message).toContain("disabled")
    }
  }),
)
