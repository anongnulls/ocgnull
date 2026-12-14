export * as CodeModeApi from "./api.js"

import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Context, Effect, Layer } from "effect"

export interface Interface {
  readonly fetch: (request: Request) => Effect.Effect<Response, Error>
}

/** Sends a Code Mode `local://` request to this process's API. The server supplies the handler. */
export class Service extends Context.Service<Service, Interface>()("@opencode/CodeModeApi") {}

const failing = (message: string): Interface => ({ fetch: () => Effect.fail(new Error(message)) })

export const unavailable = failing("local:// URLs are unavailable in this environment.")

export const disabled = failing(
  'local:// URLs are off. In a local or dev build, enable them with OCGNULL_FLAGS=local_api or "experimental": { "local_api": true }.',
)

export const node = makeGlobalNode({
  service: Service,
  layer: Layer.succeed(Service, unavailable),
  deps: [],
})

/** Older saved programs may use the previous scheme. Show one URL in tool activity and permission requests. */
export const canonical = (url: string) => url.replace(/^opencode:/i, "local:")

/** Only hostless `local:///api/...` URLs are valid. `/api/session/current` names the calling session. */
export function path(raw: string, sessionID: string) {
  const parsed = URL.parse(raw)
  if (!parsed || !canonical(raw).startsWith("local:///") || !parsed.pathname.startsWith("/api/"))
    return Effect.fail(new TypeError('Invalid local API URL. Use local:///api/..., for example "local:///api/session".'))
  const pathname = parsed.pathname.replace(/^\/api\/session\/current(?=\/|$)/, `/api/session/${sessionID}`)
  return Effect.succeed(`${pathname}${parsed.search}`)
}
