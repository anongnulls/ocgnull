import { Effect } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"

// The compatibility route remains in the protocol, but the browser plugin and
// streaming transport are absent. A normal authenticated request gets a 404.
export const makeBrowserTunnel = Effect.succeed((_request: HttpServerRequest.HttpServerRequest) =>
  Effect.succeed(HttpServerResponse.empty({ status: 404 })),
)
