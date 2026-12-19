import { expect, test } from "bun:test"
import type { SessionMessageInfo } from "@opencode/client"
import { formatSessionTranscript, stripInlineMediaFromMessages } from "../../src/mini/inline-export"

const inline = "data:image/png;base64,QUJDREVG"

test("transcript export strips inline media payloads from JSON data and Markdown tool output", () => {
  const messages = [
    {
      id: "msg_user",
      type: "user",
      text: "look",
      time: { created: 1 },
      files: [{ data: "QUJD", mime: "image/png", source: { type: "inline" }, name: "shot.png" }],
    },
    {
      id: "msg_assistant",
      type: "assistant",
      time: { created: 2 },
      content: [
        {
          type: "tool",
          id: "part_tool",
          name: "read",
          time: { created: 2 },
          state: {
            status: "completed",
            input: { path: "image.png" },
            metadata: {},
            content: [{ type: "file", uri: inline, mime: "image/png" }],
          },
        },
      ],
    },
  ] as unknown as SessionMessageInfo[]

  const stripped = stripInlineMediaFromMessages(messages)
  expect(JSON.stringify(stripped)).not.toContain("QUJD")
  expect(JSON.stringify(stripped)).not.toContain(inline)
  const assistant = stripped[1] as any
  expect(assistant.content[0].state.content[0].uri).toBe("[inline image/png]")

  const markdown = formatSessionTranscript(
    { id: "ses_1", title: "Export", time: { created: 1, updated: 2 } } as any,
    messages,
    false,
    true,
  )
  expect(markdown).not.toContain(inline)
  expect(markdown).toContain("[inline image/png]")
})
