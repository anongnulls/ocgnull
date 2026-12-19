import { expect, test } from "bun:test"
import { createPromptHistory, expandPromptPaste, promptAppend, promptCopy, promptSame } from "../../src/mini/prompt.shared"
import {
  clearExpansionOverrides,
  expansionKey,
  explorationGroupLabel,
  getExpansionOverride,
  instructionPaths,
  setExpansionOverride,
  toggleExpansionOverride,
  toolExpanded,
} from "../../src/mini/transcript"
import { messageHistoryRows, messageHistoryText } from "../../src/mini/inline-history"
import { resolveMiniSettings } from "../../src/mini/runtime.boot"
import type { MiniSettings } from "../../src/mini/types"

const settings: MiniSettings = { ...resolveMiniSettings(), tools: "show", grouping: "auto" }

function toolMessage(id: string, name: string, partID: string, path: string) {
  return {
    id,
    type: "assistant" as const,
    agent: "build",
    model: { providerID: "test", id: "model" },
    time: { created: 1, completed: 2 },
    content: [
      {
        type: "tool" as const,
        id: partID,
        name,
        time: { created: 1, ran: 1, completed: 2 },
        state: {
          status: "completed" as const,
          input: { path },
          content: [{ type: "text" as const, text: "output" }],
          metadata: {},
        },
      },
    ],
  }
}

test("expansion overrides persist per session and toggle defaults", () => {
  clearExpansionOverrides("ses_a")
  clearExpansionOverrides("ses_b")
  const key = expansionKey.tool("msg", "part")
  expect(getExpansionOverride("ses_a", key)).toBeUndefined()
  expect(toggleExpansionOverride("ses_a", key)).toBe(true)
  expect(getExpansionOverride("ses_a", key)).toBe(true)
  expect(getExpansionOverride("ses_b", key)).toBeUndefined()
  setExpansionOverride("ses_b", key, false)
  expect(getExpansionOverride("ses_a", key)).toBe(true)
  expect(getExpansionOverride("ses_b", key)).toBe(false)
  expect(toolExpanded("ses_a", "msg", "part")).toBe(true)
  expect(toolExpanded("ses_b", "msg", "part")).toBe(false)
  clearExpansionOverrides("ses_a")
  clearExpansionOverrides("ses_b")
})

test("exploration labels and instruction paths mirror fullscreen grouping", () => {
  expect(explorationGroupLabel(["read", "grep", "glob"], true)).toBe("Explored: 1 read, 2 searches")
  expect(explorationGroupLabel(["webfetch"], false)).toBe("Exploring: 1 fetch")
  expect(instructionPaths({ type: "synthetic", id: "m", text: "x", metadata: { instruction: { paths: ["a.md", 1] } } } as any)).toEqual(["a.md"])
})

test("history rows group exploration runs and expand via shared overrides", () => {
  const first = toolMessage("msg_1", "read", "part_1", "a.ts")
  const second = toolMessage("msg_2", "grep", "part_2", "b.ts")
  const collapsed = messageHistoryRows([first as any, second as any], settings)
  expect(collapsed).toHaveLength(1)
  expect(collapsed[0]).toMatchObject({ kind: "group", groupKind: "exploration", text: "▸ Explored: 1 read, 1 search" })
  const key = expansionKey.explorationGroup("msg_1", "part_1")
  const expanded = messageHistoryRows([first as any, second as any], settings, new Set([key]))
  expect(expanded).toHaveLength(3)
  expect(expanded[0]).toMatchObject({ kind: "group", text: "▾ Explored: 1 read, 1 search" })
  expect(expanded.slice(1).every((row) => row.kind === "entry" && row.depth === 1)).toBe(true)
  const ungrouped = messageHistoryRows([first as any, second as any], { ...settings, grouping: "none" })
  expect(ungrouped).toHaveLength(2)
})

test("history grouping summarizes instruction loads with loaded paths", () => {
  const instruction = (id: string, path: string) => ({
    id,
    type: "synthetic" as const,
    text: "Instructions",
    time: { created: 1 },
    metadata: { instruction: { paths: [path] } },
  })
  const rows = messageHistoryRows([instruction("msg_a", "AGENTS.md"), instruction("msg_b", "packages/AGENTS.md")] as any[], settings)
  expect(rows).toHaveLength(1)
  expect(rows[0]).toMatchObject({ kind: "group", groupKind: "instructions", text: "▸ Instructions: 2 files" })
  const key = expansionKey.instructionsGroup("msg_a")
  const expanded = messageHistoryRows(
    [instruction("msg_a", "AGENTS.md"), instruction("msg_b", "packages/AGENTS.md")] as any[],
    settings,
    new Set([key]),
  )
  expect(expanded.slice(1).map((row) => (row.kind === "entry" ? row.text : ""))).toEqual([
    "Loaded AGENTS.md",
    "Loaded packages/AGENTS.md",
  ])
})

test("collapsed history tool summaries expand per tool key", () => {
  const message = toolMessage("msg_1", "read", "part_1", "a.ts") as any
  const collapsedSettings = { ...settings, tools: "collapsed" as const }
  expect(messageHistoryText(message, collapsedSettings)).toBe("Tool read (completed) path: a.ts")
  expect(messageHistoryText(message, collapsedSettings, new Set([expansionKey.tool("msg_1", "part_1")]))).toContain("output")
})

test("prompt paste metadata copies, appends, expands, and deduplicates", () => {
  const pasted = {
    text: "a\nb\nc",
    source: { start: 0, end: 17, text: "[Pasted ~3 lines]" },
  }
  const prompt = { text: "[Pasted ~3 lines] @file", parts: [{ type: "file" as const, url: "file:///a", filename: "a", source: { type: "file", text: { start: 18, end: 23, value: "@file" } } }], pasted: [pasted] }
  const copied = promptCopy(prompt)
  expect(copied.pasted).toEqual([pasted])
  expect(promptSame(prompt, copied)).toBe(true)
  const widthMethod = "unicode" as const
  const appended = promptAppend({ text: "first", parts: [], pasted: [] }, prompt, widthMethod)
  expect(appended.pasted?.[0]?.source.start).toBeGreaterThan(0)
  const expanded = expandPromptPaste(prompt, widthMethod)
  expect(expanded.text).toBe("a\nb\nc @file")
  expect(expanded.pasted).toBeUndefined()
  const history = createPromptHistory([prompt as any])
  expect(history.items[0]?.pasted).toEqual([pasted])
})
