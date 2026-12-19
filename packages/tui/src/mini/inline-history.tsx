/** @jsxImportSource @opentui/solid */
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js"
import { TextAttributes, type InputRenderable, type ScrollBoxRenderable } from "@opentui/core"
import type { SessionMessageInfo } from "@opencode/client"
import { useData } from "../context/data"
import { useTheme } from "../context/theme"
import { useClipboard } from "../context/clipboard"
import { Keymap } from "../context/keymap"
import { useToast } from "../ui/toast"
import { useDialog } from "../ui/dialog"
import { DialogSelect, type DialogSelectOption } from "../ui/dialog-select"
import { useSessionFindExperiment } from "../config"
import { Locale } from "../util/locale"
import { useTerminalDimensions } from "../util/terminal-dimensions"
import { errorMessage } from "../util/error"

export function messageHistoryText(message: SessionMessageInfo): string {
  switch (message.type) {
    case "user":
      return message.text
    case "assistant":
      return message.content
        .flatMap((part) => {
          if (part.type === "text") return [part.text]
          if (part.type === "reasoning") return [`Reasoning: ${part.text}`]
          if (part.type === "tool") {
            const input =
              typeof part.state.input === "object" && part.state.input
                ? Object.entries(part.state.input)
                    .slice(0, 4)
                    .map(([key, value]) => `${key}: ${typeof value === "string" ? value : JSON.stringify(value)}`)
                    .join(" ")
                : ""
            const output =
              "output" in part.state && typeof part.state.output === "string"
                ? part.state.output
                : "error" in part.state && typeof part.state.error === "string"
                  ? part.state.error
                  : ""
            return [`Tool ${part.name} (${part.state.status}) ${input}${input && output ? "\n" : ""}${output}`]
          }
          return []
        })
        .join("\n")
        .trim()
    case "compaction":
      if (message.status === "failed") return `Compaction failed: ${message.error.message}`
      return message.summary ?? ""
    case "system":
      return "text" in message && typeof message.text === "string" ? message.text : message.type
    case "synthetic":
      return message.text
    case "agent-switched":
      return `Agent switched to ${message.agent}`
    case "model-switched":
      return `Model switched to ${message.model.providerID}/${message.model.id}`
    default:
      return "text" in message && typeof message.text === "string" ? message.text : message.type
  }
}

function messageRole(message: SessionMessageInfo) {
  switch (message.type) {
    case "user":
      return "You"
    case "assistant":
      return "Assistant"
    case "compaction":
      return "Compaction"
    case "system":
      return "System"
    case "synthetic":
      return "System"
    default:
      return message.type
  }
}

function messageTime(message: SessionMessageInfo) {
  return "time" in message && message.time && typeof message.time.created === "number"
    ? Locale.time(message.time.created)
    : ""
}

export function InlineHistorySurface(props: {
  sessionID: string
  nav: { open(name: string, props?: Record<string, unknown>): boolean }
  onClose: () => void
}) {
  const data = useData()
  const theme = useTheme()
  const clipboard = useClipboard()
  const toast = useToast()
  const dialog = useDialog()
  const keymap = Keymap.use()
  const dimensions = useTerminalDimensions()
  const [query, setQuery] = createSignal("")
  const [searching, setSearching] = createSignal(false)
  const [selected, setSelected] = createSignal(0)
  const [scroll, setScroll] = createSignal<ScrollBoxRenderable>()
  let input: InputRenderable | undefined
  const nodes = new Map<number, { y: number; height: number }>()

  const messages = createMemo(() => data.session.message.list(props.sessionID))
  const entries = createMemo(() =>
    messages()
      .map((message) => ({ message, text: messageHistoryText(message) }))
      .filter((entry) => entry.text.trim().length > 0 || entry.message.type === "compaction"),
  )
  const filtered = createMemo(() => {
    const needle = query().trim().toLowerCase()
    if (!needle) return entries()
    return entries().filter((entry) => {
      const haystack = `${messageRole(entry.message)} ${entry.text} ${entry.message.id}`.toLowerCase()
      return haystack.includes(needle)
    })
  })
  const selectedEntry = createMemo(() => filtered()[selected()])

  const ensureVisible = (index: number) => {
    const view = scroll()
    const node = nodes.get(index)
    if (!view || !node) return
    const y = node.y - view.y
    if (y + node.height > view.height) view.scrollBy(y + node.height - view.height)
    if (y < 0) view.scrollBy(y)
  }
  const move = (delta: number) => {
    if (filtered().length === 0) return
    const next = Math.max(0, Math.min(filtered().length - 1, selected() + delta))
    setSelected(next)
    queueMicrotask(() => ensureVisible(next))
  }
  const close = () => {
    dialog.clear()
    props.onClose()
  }
  const openActions = (entry: { message: SessionMessageInfo } | undefined) => {
    if (!entry) return
    props.nav.open("message", { messageID: entry.message.id })
  }
  const copySelected = () => {
    const entry = selectedEntry()
    if (!entry) return
    void clipboard
      .write(entry.text)
      .then(() => toast.show({ message: "Message copied to clipboard", variant: "success" }))
      .catch((cause: unknown) => toast.show({ message: errorMessage(cause), variant: "error" }))
  }

  createEffect(() => {
    filtered()
    if (selected() >= filtered().length) setSelected(Math.max(0, filtered().length - 1))
  })

  onCleanup(
    keymap.intercept(
      "key",
      ({ event, consume }) => {
        if (!searching()) return
        if (event.name === "escape" || event.name === "return") {
          consume()
          setSearching(false)
          return
        }
      },
      { priority: 200 },
    ),
  )

  Keymap.createLayer(() => ({
    mode: "modal",
    priority: 2,
    enabled: () => !searching(),
    commands: [
      { bind: "escape,q", title: "Close history", group: "History", run: close },
      { bind: "up,k", title: "Previous message", group: "History", run: () => move(-1) },
      { bind: "down,j", title: "Next message", group: "History", run: () => move(1) },
      { bind: "pageup", title: "Page up", group: "History", run: () => scroll()?.scrollBy(-10) },
      { bind: "pagedown", title: "Page down", group: "History", run: () => scroll()?.scrollBy(10) },
      { bind: "home", title: "Top", group: "History", run: () => scroll()?.scrollTo(0) },
      { bind: "end", title: "Bottom", group: "History", run: () => scroll()?.scrollTo(Infinity) },
      { bind: "return", title: "Message actions", group: "History", run: () => openActions(selectedEntry()) },
      { bind: "f,slash", title: "Search history", group: "History", run: () => setSearching(true) },
      { bind: "c", title: "Copy message", group: "History", run: copySelected },
      { bind: "x", title: "Clear search", group: "History", run: () => setQuery("") },
    ],
  }))

  return (
    <box width="100%" flexDirection="column" gap={1}>
      <box flexDirection="row" gap={2} justifyContent="space-between" flexShrink={0}>
        <text fg={theme.text.base} attributes={TextAttributes.BOLD}>
          History
          <span style={{ fg: theme.text.muted }}>
            {" "}
            · {filtered().length} of {entries().length}
            {query() ? ` · “${query()}”` : ""}
          </span>
        </text>
        <text fg={theme.text.muted} wrapMode="none">
          {searching() ? "type to filter · enter/esc done" : "f search · enter actions · c copy · esc close"}
        </text>
      </box>
      <Show when={searching()}>
        <box flexShrink={0}>
          <input
            ref={input}
            focused
            width="100%"
            value={query()}
            onInput={setQuery}
            placeholder="Search history…"
            placeholderColor={theme.text.muted}
            backgroundColor="transparent"
            focusedBackgroundColor="transparent"
            textColor={theme.text.base}
            focusedTextColor={theme.text.base}
            cursorColor={theme.text.base}
          />
        </box>
      </Show>
      <scrollbox
        ref={setScroll}
        flexGrow={1}
        maxHeight={Math.max(6, dimensions().height - 8)}
        scrollbarOptions={{ visible: false }}
      >
        <Show
          when={filtered().length > 0}
          fallback={<text fg={theme.text.muted}>{query() ? "No matching messages" : "No history yet"}</text>}
        >
          <For each={filtered()}>
            {(entry, index) => {
              const active = () => index() === selected()
              return (
                <box
                  ref={(node) => {
                    nodes.set(index(), { y: node.y, height: node.height })
                  }}
                  flexDirection="column"
                  backgroundColor={active() ? theme.background.raised.high : undefined}
                  paddingLeft={1}
                  paddingRight={1}
                  marginBottom={1}
                  onMouseUp={() => setSelected(index())}
                >
                  <box flexDirection="row" gap={2}>
                    <text
                      fg={active() ? theme.text.base : theme.text.muted}
                      attributes={active() ? TextAttributes.BOLD : undefined}
                    >
                      {messageRole(entry.message)}
                    </text>
                    <text fg={theme.text.muted}>{messageTime(entry.message)}</text>
                  </box>
                  <text fg={theme.text.base} wrapMode="word">
                    {entry.text.length > 8000 ? `${entry.text.slice(0, 8000)}…` : entry.text}
                  </text>
                </box>
              )
            }}
          </For>
        </Show>
      </scrollbox>
    </box>
  )
}

export function InlineFindSurface(props: {
  sessionID: string
  nav: { open(name: string, props?: Record<string, unknown>): boolean }
  onClose: () => void
}) {
  const data = useData()
  const theme = useTheme()
  const enabled = useSessionFindExperiment()
  const options = createMemo((): DialogSelectOption<string>[] => {
    if (!enabled()) return []
    return data.session
      .message.list(props.sessionID)
      .flatMap((message) => {
        const text = messageHistoryText(message).trim()
        if (!text) return []
        const firstLine = text.replace(/\s+/g, " ").slice(0, 120)
        return [{ message, text, firstLine }]
      })
      .toReversed()
      .map(({ message, text, firstLine }): DialogSelectOption<string> => ({
        title: firstLine,
        value: message.id,
        category: messageRole(message),
        description: text.replace(/\s+/g, " ").slice(0, 240),
        searchText: text,
        footer: messageTime(message),
      }))
  })
  if (!enabled()) {
    return (
      <box padding={2}>
        <text fg={theme.text.muted}>Session find is disabled. Enable experimental["session-find"] in settings or config.</text>
      </box>
    )
  }
  return (
    <DialogSelect<string>
      title="Find in session"
      searchInTitle
      titlePlaceholder="Find in session"
      options={options()}
      onCancel={props.onClose}
      onSelect={(option) => {
        props.nav.open("message", { messageID: option.value })
      }}
    />
  )
}
