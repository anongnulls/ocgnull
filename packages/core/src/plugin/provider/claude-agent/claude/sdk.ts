export * as ClaudeSDK from "./sdk.js"

const importSdk = () => import("#claude-agent-sdk")

// Loaded on first use, so ocgnull starts without loading the SDK.
let sdk: ReturnType<typeof importSdk> | undefined

export function load() {
  // SDK diagnostics use the parent process's profile, independently of the child environment.
  if (process.env.DEBUG_CLAUDE_AGENT_SDK) {
    throw new Error("Unset DEBUG_CLAUDE_AGENT_SDK before using Claude Agent.")
  }
  sdk ??= importSdk().catch((cause) => {
    // Let the next request try again, for example after the SDK is installed.
    sdk = undefined
    throw new Error("Claude Agent SDK isn't installed. Install @anthropic-ai/claude-agent-sdk to use Claude Agent.", {
      cause,
    })
  })
  return sdk
}
