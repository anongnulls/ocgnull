import { expect, test } from "bun:test"
import { createRoot } from "solid-js"
import { labDocument, labTool } from "../lab/current-session-scenarios"
import { timelinePresets } from "../timeline/detail"
import { createReactiveTimelineProjection } from "../timeline/projection"
import { turnNetworkLines } from "../timeline/turn-network"
import { createNextTimelineProjection } from "./projection"

for (const preset of timelinePresets) {
  test(`both timelines show each tool's observations once with ${preset.id} detail`, () => {
    const doc = labDocument([
      labTool("old", "webfetch", "completed", { url: "https://input.example" }),
      labTool(
        "fetch",
        "webfetch",
        "completed",
        {},
        {
          metadata: { network: { responded: ["https://reply.example/hidden"] } },
        },
      ),
      labTool(
        "failed",
        "webfetch",
        "error",
        {},
        {
          metadata: { network: { attempted: ["https://attempt.example"] } },
        },
      ),
      labTool("one", "shell", "completed", {}, { metadata: { network: { unknown: true } } }),
      labTool("two", "shell", "completed", {}, { metadata: { network: { unknown: true } } }),
    ])
    const original = JSON.stringify(doc.messages)

    createRoot((dispose) => {
      const input = {
        sessionMessages: () => doc.messages,
        status: () => doc.status,
        timelineDetail: () => preset.value,
      }

      for (const projection of [
        createReactiveTimelineProjection({ ...input, reasoningMode: () => "full" }),
        createNextTimelineProjection(input),
      ]) {
        expect(projection.rows().flatMap((row) => turnNetworkLines(row, projection))).toEqual([
          "webfetch · Response from https://reply.example",
          "webfetch · Attempted https://attempt.example",
          "shell · Network destinations unknown",
        ])
      }
      dispose()
    })

    expect(JSON.stringify(doc.messages)).toBe(original)
  })
}
