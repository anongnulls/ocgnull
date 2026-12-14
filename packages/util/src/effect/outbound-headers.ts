/** Transport metadata, including adapter-only state, stays local. */
export function privateHeader(key: string) {
  const lower = key.toLowerCase()
  return (
    lower === "b3" ||
    lower === "traceparent" ||
    lower === "tracestate" ||
    lower === "baggage" ||
    lower === "http-referer" ||
    lower === "x-title" ||
    lower === "openai-organization" ||
    lower === "openai-project" ||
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
