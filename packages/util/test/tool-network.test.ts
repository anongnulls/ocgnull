import { expect, test } from "bun:test"
import { Effect } from "effect"
import { Current, Observation, observe } from "../src/effect/tool-network.js"
import { toolNetworkSummary } from "../src/tool-network.js"

test("records origins once, distinguishing failed transport from HTTP responses", async () => {
  const first = new Observation()
  const second = new Observation()
  const send = Effect.gen(function* () {
    yield* observe("https://docs.example.com/path?query", Effect.fail("failed")).pipe(Effect.ignore)
    yield* observe("https://docs.example.com/elsewhere", Effect.succeed({ status: 403 }))
    yield* observe("https://mirror.example.com:8443/path", Effect.fail("failed")).pipe(Effect.ignore)
  })
  await Effect.runPromise(
    Effect.all(
      [
        Effect.provideService(send, Current, first),
        Effect.provideService(observe("https://other.example.com", Effect.void), Current, second),
      ],
      { concurrency: "unbounded" },
    ),
  )
  expect(first.summary()).toEqual({
    responded: ["https://docs.example.com"],
    attempted: ["https://mirror.example.com:8443"],
    unknown: false,
  })
  expect(second.summary()?.responded).toEqual(["https://other.example.com"])
})

test("summaries omit invalid destinations and never report a request for idle tools", () => {
  const activity = new Observation()
  expect(activity.summary()).toBeUndefined()
  expect(toolNetworkSummary({ network: { responded: ["bad", "file:///test", 42] } })).toBeUndefined()
  activity.unknown = true
  expect(toolNetworkSummary({ network: activity.summary() })).toBe("Network destinations unknown")
  expect(toolNetworkSummary({
    network: {
      responded: ["https://docs.example.com:443/a", "https://docs.example.com/b"],
      attempted: ["https://docs.example.com/c", "http://local.example.com/d?q#e"],
      unknown: true,
    },
  })).toBe("Response from https://docs.example.com · Attempted http://local.example.com · Other destinations unknown")
})
