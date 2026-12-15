import { expect } from "bun:test"
import { BrowserTunnelGateway } from "@opencode/core/experimental/browser-tunnel"
import { BROWSER_TUNNEL_PATH } from "@opencode/protocol/groups/experimental/browser-tunnel"
import { Effect } from "effect"
import { HttpServerRequest } from "effect/http"
import { it } from "../../core/test/lib/effect"
import { makeBrowserTunnel } from "../src/handlers/experimental/browser-tunnel"

it.effect("the removed browser stream transport neither issues tickets nor registers a host", () =>
  Effect.gen(function* () {
    const gateway = yield* BrowserTunnelGateway.make()
    const unavailable = yield* gateway.issueTicket({}).pipe(Effect.flip)
    expect(unavailable.message).toMatch(/unavailable/)
    expect(gateway.hostForLocation(Effect.succeed(true))).toEqual({})
    yield* gateway.addReservedLocalPort(1234)
    expect(gateway.reservedLocalPorts().size).toBe(0)
  }),
)

it.effect("the browser stream compatibility endpoint is unavailable", () =>
  Effect.gen(function* () {
    const handler = yield* makeBrowserTunnel
    const request = HttpServerRequest.fromWeb(new Request(new URL(BROWSER_TUNNEL_PATH, "http://localhost")))
    const response = yield* handler(request)
    expect(response.status).toBe(404)
  }),
)
