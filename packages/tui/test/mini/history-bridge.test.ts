import { expect, test } from "bun:test"
import { historyToPrompt, promptToHistory } from "../../src/mini/history-bridge"

test("history conversion keeps metadata and mode while dropping media bytes", () => {
  const prompt = {
    text: "check this",
    parts: [
      { type: "file" as const, url: "data:image/png;base64,AAAA", filename: "shot.png", mime: "image/png" },
      { type: "file" as const, url: "file:///tmp/notes.txt", filename: "notes.txt" },
      { type: "skill" as const, id: "demo", source: { start: 0, end: 5, value: "@demo" } },
      { type: "agent" as const, name: "build" },
    ],
  }
  const info = promptToHistory(prompt)
  expect(info).toBeDefined()
  expect(info!.files?.map((file) => file.uri)).toEqual(["file:///tmp/notes.txt"])
  expect(String(info!.skills?.[0]?.id)).toBe("demo")
  expect(JSON.stringify(info)).not.toContain("base64")
  const restored = historyToPrompt({ ...info!, mode: "shell" })
  expect(restored.mode).toBe("shell")
  expect(restored.parts.map((part) => part.type)).toEqual(["file", "agent", "skill"])
})

test("history conversion ignores empty prompts", () => {
  expect(promptToHistory({ text: "   ", parts: [] })).toBeUndefined()
})
