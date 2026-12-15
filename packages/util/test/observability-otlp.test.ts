import { expect, test } from "bun:test"
import { Effect } from "effect"
import { Otlp } from "../src/observability/otlp.js"

test("OTLP exporter is permanently disabled and emits zero requests", async () => {
  const requests: unknown[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      requests.push(await request.text())
      return Response.json({})
    },
  })

  try {
    const app = { client: "test", version: "1.0.0", channel: "local" }
    expect(Otlp.loggers({ endpoint: server.url.origin, headers: "x-otel-test=present" }, app)).toEqual([])
    const tracing = Otlp.tracingLayer({ endpoint: server.url.origin, headers: "x-otel-test=present" }, app)
    await Effect.void.pipe(Effect.withSpan("otlp-noop"), Effect.provide(tracing), Effect.scoped, Effect.runPromise)
    expect(requests).toHaveLength(0)
    expect(Otlp.resource(app).serviceName).toBe("ocgnull")
  } finally {
    server.stop(true)
  }
})
