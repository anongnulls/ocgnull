export interface ToolNetwork {
  responded: string[]
  attempted: string[]
  unknown: boolean
}

/** User-facing observations never include credentials, path, query or fragment. */
export function httpOrigin(input: string): string | undefined {
  const url = URL.parse(input)
  if (url?.protocol === "http:" || url?.protocol === "https:") return url.origin
}

function origins(values: unknown): Set<string> {
  const result = new Set<string>()
  if (!Array.isArray(values)) return result
  for (const value of values) {
    if (typeof value !== "string") continue
    const origin = httpOrigin(value)
    if (origin) result.add(origin)
  }
  return result
}

export function toolNetworkSummary(metadata: unknown): string | undefined {
  if (!metadata || typeof metadata !== "object" || !("network" in metadata)) return
  const network = metadata.network
  if (!network || typeof network !== "object") return
  const responded = origins("responded" in network && network.responded)
  const attempted = origins("attempted" in network && network.attempted)
  for (const origin of responded) attempted.delete(origin)
  const parts: string[] = []
  if (responded.size) parts.push("Response from " + [...responded].join(", "))
  if (attempted.size) parts.push("Attempted " + [...attempted].join(", "))
  if ("unknown" in network && network.unknown === true) {
    parts.push(parts.length ? "Other destinations unknown" : "Network destinations unknown")
  }
  return parts.join(" · ") || undefined
}
