import { toolNetworkSummary } from "@opencode/util/tool-network"
import { createMemo, For, Show } from "solid-js"
import { currentToolMetadata } from "../message/current-tool-state"
import { toolName } from "./facts"
import type { createReactiveTimelineProjection } from "./projection"
import type { TimelineRow } from "./timeline-row"

type Projection = Pick<
  ReturnType<typeof createReactiveTimelineProjection>,
  "lastAssistantGroupKey" | "assistantMessagesByParent"
>

// Use the original calls even when the timeline groups them, flattens scripts or hides tool rows.
export function turnNetworkLines(row: TimelineRow.TimelineRow, projection: Projection) {
  if (row._tag !== "AssistantPart" && row._tag !== "UserMessage") return []
  const last = projection.lastAssistantGroupKey().get(row.userMessageID)
  if (row._tag === "AssistantPart" ? row.group.key !== last : last !== undefined) return []

  const lines = new Set<string>()
  for (const message of projection.assistantMessagesByParent().get(row.userMessageID) ?? []) {
    for (const part of message.content) {
      if (part.type !== "tool") continue
      const summary = toolNetworkSummary(currentToolMetadata(part))
      if (summary) lines.add(`${toolName(part.name)} · ${summary}`)
    }
  }
  return [...lines]
}

export function TurnNetwork(props: { row: TimelineRow.TimelineRow; projection: Projection; padding: string }) {
  const lines = createMemo(() => turnNetworkLines(props.row, props.projection))
  return (
    <Show when={lines().length}>
      <div
        data-slot="turn-network"
        dir="ltr"
        class={`mt-2 text-13-regular leading-text-compact text-v2-text-text-muted [overflow-wrap:anywhere] ${props.padding}`}
      >
        <For each={lines()}>{(line) => <div>{line}</div>}</For>
      </div>
    </Show>
  )
}
