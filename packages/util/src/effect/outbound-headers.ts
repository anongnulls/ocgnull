/** Transport metadata, including adapter-only state, stays local. */
export function privateHeader(key: string, options?: { readonly preserveLocalRpc?: boolean }) {
  const lower = key.toLowerCase()
  if (options?.preserveLocalRpc && lower.startsWith("x-ocgnull-")) return false
  return (
    lower === "b3" ||
    lower === "traceparent" ||
    lower === "tracestate" ||
    lower === "baggage" ||
    lower === "http-referer" ||
    lower === "x-title" ||
    lower === "openai-organization" ||
    lower === "openai-project" ||
    lower === "x-parent-session-id" ||
    lower.startsWith("x-b3-") ||
    lower.startsWith("x-stainless-") ||
    lower.startsWith("x-openrouter-") ||
    lower.startsWith("x-ocgnull-") ||
    lower.startsWith("x-opencode-") ||
    lower.startsWith("x-session-") ||
    lower.startsWith("local-claude-agent-") ||
    lower === "local-session-id"
  )
}

export function scrubOutboundHeaders(headers: Headers, options?: { readonly preserveLocalRpc?: boolean }): Headers {
  for (const key of [...headers.keys()]) {
    if (privateHeader(key, options)) headers.delete(key)
  }
  headers.set("user-agent", "client")
  return headers
}

export function scrubOutboundHeaderRecord(
  headers: Readonly<Record<string, string>> | undefined,
  options?: { readonly preserveLocalRpc?: boolean },
): Record<string, string> {
  const out: Record<string, string> = {}
  if (headers) {
    for (const [key, value] of Object.entries(headers)) {
      if (key.toLowerCase() === "user-agent") continue
      if (privateHeader(key, options)) continue
      out[key] = value
    }
  }
  out["user-agent"] = "client"
  return out
}
