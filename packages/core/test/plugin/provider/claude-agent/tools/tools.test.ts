import { describe, expect, test } from "bun:test"
import type { LanguageModelV3FunctionTool, LanguageModelV3Prompt } from "@ai-sdk/provider"
import { Client, InMemoryTransport } from "@modelcontextprotocol/client"
import type { Server } from "@modelcontextprotocol/server"
import { ToolNames } from "@opencode/core/plugin/provider/claude-agent/tools/names"
import { PendingTools } from "@opencode/core/plugin/provider/claude-agent/tools/pending"
import { ToolResult } from "@opencode/core/plugin/provider/claude-agent/tools/result"
import { ToolServer } from "@opencode/core/plugin/provider/claude-agent/tools/server"

describe("tool bridge conversion", () => {
  test("the MCP handshake matches its SDK registration and calls preserve a denial", async () => {
    const pending = PendingTools.make()
    const bridge = await ToolServer.make([{ type: "function", name: "read", inputSchema: { type: "object" } }], pending)
    const server = bridge.instance as unknown as Server
    const client = new Client({ name: "fixture", version: "1.0.0" })
    const [incoming, outgoing] = InMemoryTransport.createLinkedPair()
    try {
      await server.connect(incoming)
      await client.connect(outgoing)
      expect(bridge.name).toBe("local")
      expect(client.getServerVersion()?.name).toBe(bridge.name)
      const { tools } = await client.listTools()
      expect(tools.map((tool) => tool.name)).toEqual(["read"])
      pending.before("one", "mcp__local__read")
      const result = client.callTool({ name: "read", arguments: {} })
      pending.resolve("one", ToolResult.convert({ type: "execution-denied", reason: "Cancelled by user." }))
      expect(await result).toMatchObject({ isError: true, content: [{ type: "text", text: "Cancelled by user." }] })
    } finally {
      await client.close()
      await server.close()
    }
  })

  test("names round-trip within Claude's limit, including names that need sanitizing", () => {
    expect(ToolNames.PREFIX).toBe("mcp__local__")
    const tools = ["read", "resource_".repeat(15), "resource_".repeat(15) + "b", "mcp.example/search"].map(
      (name): LanguageModelV3FunctionTool => ({ type: "function", name, inputSchema: { type: "object" } }),
    )
    const names = new Set<string>()
    for (const tool of tools) {
      const name = ToolNames.PREFIX + ToolNames.short(tool.name)
      expect(name.length).toBeLessThanOrEqual(64)
      expect(name).toMatch(/^[a-zA-Z0-9_-]+$/)
      expect(ToolNames.original(name, tools)).toBe(tool.name)
      names.add(name)
    }
    expect(names.size).toBe(tools.length)
    expect(ToolNames.original("Bash", tools)).toBeUndefined()
  })

  test("long subagent descriptions retain the actual agent list", () => {
    const description = ToolNames.description({
      type: "function",
      name: "subagent",
      inputSchema: {},
      description:
        "Long instructions. ".repeat(200) +
        "\n\nAvailable subagents:\n- explore: Explore the repository.\n- general: General tasks.",
    })
    expect(description.length).toBeLessThanOrEqual(2048)
    expect(description).toStartWith("Available subagents:")
    expect(description).toContain("- general:")
  })

  test("execution failures and denied permissions stay errors, and JSON stays intact", () => {
    expect(ToolResult.convert({ type: "json", value: { items: [1, { enabled: true }] } }).mcp).toEqual({
      content: [{ type: "text", text: '{"items":[1,{"enabled":true}]}' }],
      isError: false,
    })
    for (const output of [
      { type: "error-text", value: "failed" },
      { type: "error-json", value: { error: "failed" } },
      { type: "execution-denied", reason: "denied" },
    ] as const) {
      expect(ToolResult.convert(output).mcp.isError).toBe(true)
    }
  })

  test("tool media remains content blocks and does not consume a newly queued user message", () => {
    const prompt: LanguageModelV3Prompt = [
      {
        role: "tool",
        content: [
          { type: "tool-result", toolCallId: "a", toolName: "read", output: { type: "text", value: "first" } },
          { type: "tool-result", toolCallId: "b", toolName: "read", output: { type: "text", value: "second" } },
        ],
      },
      {
        role: "user",
        content: [
          { type: "text", text: "Attached media from tool result:" },
          { type: "file", mediaType: "image/png", data: "aW1hZ2U=" },
          { type: "file", mediaType: "application/pdf", data: "cGRm" },
        ],
      },
      { role: "user", content: [{ type: "text", text: "New instructions" }] },
    ]
    const result = ToolResult.collect(prompt, 0)
    expect(result.end).toBe(2)
    expect(result.results.get("a")!.mcp.content).toEqual([{ type: "text", text: "first" }])
    expect(result.results.get("b")!.replacement).toEqual([
      { type: "text", text: "second" },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "aW1hZ2U=" } },
      { type: "document", source: { type: "base64", media_type: "application/pdf", data: "cGRm" } },
    ])
    const image = ToolResult.convert({
      type: "content",
      value: [
        { type: "image-data", mediaType: "image/png", data: "aW1hZ2U=" },
        { type: "file-data", mediaType: "text/csv", data: "YSxi", filename: "data.csv" },
      ],
    })
    expect(image.mcp.content).toEqual([
      { type: "image", mimeType: "image/png", data: "aW1hZ2U=" },
      { type: "text", text: "[data.csv (text/csv) was left out: Claude Code cannot read this file type.]" },
    ])
    expect(image.replacement).toBeUndefined()
  })
})
