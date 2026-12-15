import { Layer } from "effect"
import { runID } from "./shared.js"

export interface Options {
  readonly endpoint?: string
  readonly headers?: string
}

export interface App {
  readonly client: string
  readonly version: string
  readonly channel: string
}

function resourceAttributes() {
  const value = process.env.OTEL_RESOURCE_ATTRIBUTES
  if (!value) return {}
  try {
    return Object.fromEntries(
      value.split(",").map((entry) => {
        const index = entry.indexOf("=")
        if (index < 1) throw new Error("Invalid OTEL_RESOURCE_ATTRIBUTES entry")
        return [decodeURIComponent(entry.slice(0, index)), decodeURIComponent(entry.slice(index + 1))]
      }),
    )
  } catch {
    return {}
  }
}

export function resource(app: App = { client: "ocgnull", version: "unknown", channel: "local" }): {
  serviceName: string
  serviceVersion: string
  attributes: Record<string, string>
} {
  return {
    serviceName: "ocgnull",
    serviceVersion: app.version,
    attributes: {
      ...resourceAttributes(),
      "deployment.environment.name": app.channel,
      "ocgnull.client": app.client,
      "ocgnull.run": runID(),
      "service.instance.id": runID(),
    },
  }
}

/** Remote OTLP log export is permanently disabled in ocgnull. */
export function loggers(_options: Options | undefined, _app: App): readonly never[] {
  return []
}

/** Remote OTLP trace export is permanently disabled in ocgnull. */
export function tracingLayer(_options: Options | undefined, _app: App) {
  return Layer.empty
}

export * as Otlp from "./otlp.js"
