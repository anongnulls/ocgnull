import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { AI, ai } from "../src/effect.js"
import { Google } from "../src/providers/google.js"
import { it } from "./lib/effect.js"
import { dynamicResponse, json, observe, settle, type Call } from "./lib/http.js"
import { queued } from "./lib/queued-image.js"

const layer = (handler: Parameters<typeof dynamicResponse>[0]) =>
  AI.layer.pipe(Layer.provideMerge(dynamicResponse(handler)))

const completedJob = (calls: Array<Call>) =>
  layer((input) =>
    observe(calls, input).pipe(
      Effect.map(({ call }) =>
        json(input, call.method === "POST" ? { id: "job" } : { status: "done", url: "https://queued.test/out.png" }),
      ),
    ),
  )

const model = queued()

describe("ai.image.start / status / result / cancel", () => {
  it.effect("start submits and returns the job ID without polling", () =>
    Effect.gen(function* () {
      const calls: Array<Call> = []
      const job = yield* ai.image
        .start({ model, prompt: "A lighthouse" })
        .pipe(
          Effect.provide(layer((input) => observe(calls, input).pipe(Effect.map(() => json(input, { id: "job_1" }))))),
        )
      expect(job).toEqual({ id: "job_1" })
      expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual(["POST https://queued.test/jobs"])
      expect(JSON.parse(calls[0].body)).toEqual({ prompt: "A lighthouse" })
    }),
  )

  it.effect("status reads one status per call by job ID", () =>
    Effect.gen(function* () {
      const calls: Array<Call> = []
      const statuses = yield* Effect.all([
        ai.image.status(model, "job/1"),
        ai.image.status(model, "job/1", { apiKey: "call-key" }),
      ]).pipe(
        Effect.provide(
          layer((input) =>
            observe(calls, input).pipe(
              Effect.map(({ nth }) =>
                json(input, nth === 1 ? { status: "pending", progress: 0.4 } : { status: "done", url: "x" }),
              ),
            ),
          ),
        ),
      )
      expect(statuses).toEqual([{ status: "running", progress: 0.4 }, { status: "completed" }])
      expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
        "GET https://queued.test/jobs/job%2F1",
        "GET https://queued.test/jobs/job%2F1",
      ])
      // A call's own key wins over the provider's credential.
      expect(calls.map((call) => call.headers.get("authorization"))).toEqual(["Bearer test", "Bearer call-key"])
    }),
  )

  it.effect("authenticates absolute job URLs only on the provider origin", () =>
    Effect.gen(function* () {
      const calls: Array<Call> = []
      const client = layer((input) => observe(calls, input).pipe(Effect.map(() => json(input, { status: "pending" }))))
      const status = (url: string) =>
        ai.image
          .status(
            queued(true, () => url),
            "job",
          )
          .pipe(Effect.provide(client))
      yield* status("https://queued.test:443/jobs/job")
      const failure = yield* Effect.flip(status("https://different.test/jobs/job"))
      expect(failure.reason._tag).toBe("InvalidRequest")
      expect(calls.map((call) => call.url)).toEqual(["https://queued.test/jobs/job"])
      expect(calls[0].headers.get("authorization")).toBe("Bearer test")
    }),
  )

  it.effect("anchors absolute job calls to the submit endpoint when no base URL is set", () =>
    Effect.gen(function* () {
      const calls: Array<Call> = []
      const client = completedJob(calls)
      const submit = { path: "https://queued.test/v1/submit" }
      const absolute = queued(true, (id) => `https://queued.test:443/jobs/${id}`, submit)
      const { id } = yield* ai.image.start({ model: absolute, prompt: "A lighthouse" }).pipe(Effect.provide(client))
      yield* ai.image.status(absolute, id).pipe(Effect.provide(client))
      yield* ai.image.result(absolute, id).pipe(Effect.provide(client))
      yield* ai.image.cancel(absolute, id).pipe(Effect.provide(client))
      const other = queued(true, () => "https://different.test/jobs/job", submit)
      for (const call of [ai.image.status(other, id), ai.image.result(other, id), ai.image.cancel(other, id)]) {
        const failure = yield* Effect.flip(call).pipe(Effect.provide(client))
        expect(failure.reason._tag).toBe("InvalidRequest")
      }
      expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
        "POST https://queued.test/v1/submit",
        "GET https://queued.test/jobs/job",
        "GET https://queued.test/jobs/job",
        "DELETE https://queued.test/jobs/job",
      ])
      expect(calls.every((call) => call.headers.get("authorization") === "Bearer test")).toBe(true)
    }),
  )

  it.effect("retains a dynamic submit origin for polling without trusting a detached job URL", () =>
    Effect.gen(function* () {
      const calls: Array<Call> = []
      const client = completedJob(calls)
      const dynamic = queued(true, () => "https://queued.test/jobs/job", { path: () => "https://queued.test/submit" })
      const response = yield* settle(ai.image.generate({ model: dynamic, prompt: "A lighthouse" }), 5).pipe(
        Effect.provide(client),
      )
      expect(response.images).toHaveLength(1)
      const detached = yield* ai.image.status(dynamic, "job").pipe(Effect.flip, Effect.provide(client))
      expect(detached.reason._tag).toBe("InvalidRequest")
      expect(calls.map((call) => call.url)).toEqual([
        "https://queued.test/submit",
        "https://queued.test/jobs/job",
        "https://queued.test/jobs/job",
      ])
    }),
  )

  it.effect("result fails while the job is running and returns the images once it completes", () =>
    Effect.gen(function* () {
      const pending = yield* ai.image
        .result(model, "job_1")
        .pipe(Effect.flip, Effect.provide(layer((input) => Effect.succeed(json(input, { status: "pending" })))))
      expect(pending.reason._tag).toBe("JobIncomplete")
      expect(pending.message).toContain("has not finished")

      const response = yield* ai.image
        .result(model, "job_1")
        .pipe(
          Effect.provide(
            layer((input) => Effect.succeed(json(input, { status: "done", url: "https://queued.test/out.png" }))),
          ),
        )
      expect(response.images.map((image) => image.source)).toEqual([
        { type: "url", url: "https://queued.test/out.png", mediaType: "image/png", expiresAt: undefined },
      ])
    }),
  )

  it.effect("cancel calls the provider when it has a cancel call and fails typed when it has none", () =>
    Effect.gen(function* () {
      const calls: Array<Call> = []
      yield* ai.image
        .cancel(model, "job_1")
        .pipe(Effect.provide(layer((input) => observe(calls, input).pipe(Effect.map(() => json(input, {}))))))
      expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual(["DELETE https://queued.test/jobs/job_1"])

      const error = yield* ai.image
        .cancel(queued(false), "job_1")
        .pipe(Effect.flip, Effect.provide(layer(() => Effect.die("cancel reached the network"))))
      expect(error.reason._tag).toBe("Unsupported")
      expect("operation" in error.reason && error.reason.operation).toBe("image.cancel")
    }),
  )

  it.effect("generate still polls a queued route to the result", () =>
    Effect.gen(function* () {
      const calls: Array<Call> = []
      const response = yield* settle(
        ai.image.generate({ model, prompt: "A lighthouse" }, { poll: { interval: "1 second" } }),
        5,
      ).pipe(
        Effect.provide(
          layer((input) =>
            observe(calls, input).pipe(
              Effect.map(({ call, nth }) => {
                if (call.method === "POST") return json(input, { id: "job_1" })
                return json(
                  input,
                  nth === 1 ? { status: "pending" } : { status: "done", url: "https://queued.test/a.png" },
                )
              }),
            ),
          ),
        ),
      )
      expect(response.images).toHaveLength(1)
      expect(calls[0].method).toBe("POST")
    }),
  )

  it.effect("every job call fails with UnsupportedOperation on an inline route before sending", () =>
    Effect.gen(function* () {
      const inline = Google.google({ apiKey: "test" }).image("gemini-3.1-flash-image", { api: "google-images" })
      const errors = yield* Effect.all(
        [
          ai.image.start({ model: inline, prompt: "A lighthouse" }),
          ai.image.status(inline, "job_1"),
          ai.image.result(inline, "job_1"),
          ai.image.cancel(inline, "job_1"),
        ].map((effect) => Effect.flip(effect)),
      )
      expect(errors.map((error) => [error.reason._tag, "operation" in error.reason && error.reason.operation])).toEqual(
        [
          ["Unsupported", "image.start"],
          ["Unsupported", "image.status"],
          ["Unsupported", "image.result"],
          ["Unsupported", "image.cancel"],
        ],
      )
    }).pipe(Effect.provide(layer(() => Effect.die("an unsupported job call reached the network")))),
  )
})
