import { expect, test } from "bun:test"
import { completedToolUpdate } from "../../src/acp/tool"

test("tool updates carry only valid inline images across parameter lists", () => {
  const update = completedToolUpdate({
    toolCallId: "image",
    toolName: "read",
    input: {},
    cwd: "/workspace",
    content: [
      { type: "file", mime: "image/png", uri: "data:image/png;charset=utf-8;foo=bar;base64,AQID" },
      { type: "file", mime: "image/png", uri: "data:image/png" + ";".repeat(20_000) + ",AQID" },
    ],
  })
  expect(update.content).toEqual([{ type: "content", content: { type: "image", mimeType: "image/png", data: "AQID" } }])
})
