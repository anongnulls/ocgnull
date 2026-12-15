import { expect, test } from "bun:test"
import { completedToolUpdate, errorToolUpdate } from "../../src/acp/tool"

test("ACP reports tool destinations in completed and failed calls", () => {
  const input = {
    toolCallId: "tool_call",
    toolName: "webfetch",
    input: {},
    cwd: "/workspace",
    metadata: { network: { responded: ["https://example.com/doc?query"] } },
    content: [{ type: "text" as const, text: "partial" }],
  }
  for (const update of [completedToolUpdate(input), errorToolUpdate({ ...input, error: "failed" })]) {
    expect(update.content?.at(-1)).toEqual({
      type: "content",
      content: { type: "text", text: "Response from https://example.com" },
    })
  }
})
