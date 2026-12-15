import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { ClaudeSDK } from "../../../../../src/plugin/provider/claude-agent/claude/sdk.js"
import { ClaudeAgentError } from "../../../../../src/plugin/provider/claude-agent/language-model/claude-agent-error.js"

describe("ClaudeSDK bundled resolution", () => {
  test("resolves sibling node_modules/@anthropic-ai/claude-agent-sdk next to standalone CLI binary", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ocgnull-sdk-cli-"))
    try {
      const binDir = path.join(tmp, "bin")
      const sdkDir = path.join(tmp, "node_modules", "@anthropic-ai", "claude-agent-sdk")
      fs.mkdirSync(binDir, { recursive: true })
      fs.mkdirSync(sdkDir, { recursive: true })
      const fakeBin = path.join(binDir, "ocgnull")
      fs.writeFileSync(fakeBin, "")
      fs.writeFileSync(
        path.join(sdkDir, "package.json"),
        JSON.stringify({ name: "@anthropic-ai/claude-agent-sdk", main: "sdk.mjs", exports: { ".": { default: "./sdk.mjs" } } }),
      )
      const sdkEntry = path.join(sdkDir, "sdk.mjs")
      fs.writeFileSync(sdkEntry, "export const query = () => {}\n")

      expect(ClaudeSDK.resolveBundledSdkEntry(fakeBin)).toBe(fs.realpathSync(sdkEntry))
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  test("resolves sibling node_modules/@anthropic-ai/claude-agent-sdk inside macOS Contents/Helpers", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ocgnull-sdk-app-"))
    try {
      const helpersDir = path.join(tmp, "Contents", "Helpers")
      const sdkDir = path.join(helpersDir, "node_modules", "@anthropic-ai", "claude-agent-sdk")
      fs.mkdirSync(sdkDir, { recursive: true })
      const fakeBin = path.join(helpersDir, "ocgnull")
      fs.writeFileSync(fakeBin, "")
      const sdkEntry = path.join(sdkDir, "sdk.mjs")
      fs.writeFileSync(sdkEntry, "export const query = () => {}\n")

      expect(ClaudeSDK.resolveBundledSdkEntry(fakeBin)).toBe(fs.realpathSync(sdkEntry))
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  test("ClaudeAgentError rewrites /login hint to isolated ocgnull auth login claude-agent", () => {
    const handle = ClaudeAgentError.make()
    const err = handle({
      type: "result",
      subtype: "success",
      is_error: true,
      result: "Not authenticated. Please run /login to continue.",
    } as never)
    expect(err?.message).toContain("ocgnull auth login claude-agent")
    expect(err?.message).not.toContain("claude auth login")
  })
})
