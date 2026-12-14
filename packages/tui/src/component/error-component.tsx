import { TextAttributes, type ScrollBoxRenderable } from "@opentui/core"
import { useKeyboard } from "@opentui/solid"
import { useTerminalDimensions } from "../util/terminal-dimensions"
import { createMemo, createSignal, For, Show } from "solid-js"
import stripAnsi from "strip-ansi"
import { getScrollAcceleration } from "../util/scroll"
import { useClipboard } from "../context/clipboard"
import { useExit } from "../context/exit"
import { useTuiApp } from "../context/runtime"
import { useThemes } from "../context/theme"
import type { ComponentTheme } from "../theme/component"

type ErrorProps = { error: Error; reset: () => void }

export function ThemedErrorComponent(props: ErrorProps) {
  const themes = useThemes()
  return <ErrorComponent {...props} mode={themes.mode()} theme={themes.current} monochrome={themes.isMonochrome()} />
}

export function ErrorComponent(
  props: ErrorProps & {
    mode?: "dark" | "light"
    theme?: ComponentTheme
    monochrome?: boolean
  },
) {
  const term = useTerminalDimensions()
  const exit = useExit()
  const clipboard = useClipboard()
  const app = useTuiApp()
  const [copyState, setCopyState] = createSignal<"idle" | "copied" | "failed">("idle")

  // The outer error boundary also works if theme initialization itself fails.
  const monochrome = () => props.monochrome !== false
  const colors = createMemo(() => {
    const theme = props.theme
    if (theme) {
      return {
        bg: theme.background.base,
        element: theme.background.raised.base,
        borderSubtle: theme.border.base,
        text: theme.text.base,
        muted: theme.text.muted,
        primary: theme.background.selection,
        onPrimary: theme.text.selection,
        error: theme.text.feedback.error.base,
        success: theme.text.feedback.success.base,
      }
    }
    return props.mode === "light"
      ? {
          bg: "#ffffff",
          element: "#f5f5f5",
          borderSubtle: "#d4d4d4",
          text: "#141414",
          muted: "#737373",
          primary: "#000000",
          onPrimary: "#ffffff",
          error: "#000000",
          success: "#141414",
        }
      : {
          bg: "#000000",
          element: "#0d0d0d",
          borderSubtle: "#242424",
          text: "#ebebeb",
          muted: "#787878",
          primary: "#ffffff",
          onPrimary: "#000000",
          error: "#ffffff",
          success: "#ebebeb",
        }
  })
  const message = () => stripAnsi(props.error.message) || "An unknown error occurred."
  const stack = () => stripAnsi(props.error.stack || "") || "No stack trace available."

  const copyReport = () => {
    void clipboard
      .write(`TUI version ${app.version}\nThe session stopped unexpectedly.`)
      .then(() => setCopyState("copied"))
      .catch(() => setCopyState("failed"))
  }

  const actions = [
    {
      key: "c",
      label: () => ({ idle: "Copy summary", copied: "✓ Copied", failed: "Copy failed" })[copyState()],
      copy: true,
      onUse: copyReport,
    },
    { key: "r", label: () => "Restart", onUse: props.reset },
    { key: "q", label: () => "Quit", onUse: () => exit() },
  ]
  const [selected, setSelected] = createSignal(0)
  const move = (delta: number) => setSelected((prev) => (prev + delta + actions.length) % actions.length)
  let scroll: ScrollBoxRenderable | undefined

  useKeyboard((evt) => {
    if (evt.ctrl && evt.name === "c") return exit()
    if (evt.name === "return") {
      evt.preventDefault()
      evt.stopPropagation()
      return actions[selected()].onUse()
    }
    if (evt.name === "left") {
      evt.preventDefault()
      evt.stopPropagation()
      return move(-1)
    }
    if (evt.name === "right") {
      evt.preventDefault()
      evt.stopPropagation()
      return move(1)
    }
    if (evt.name === "tab") {
      evt.preventDefault()
      evt.stopPropagation()
      return move(evt.shift ? -1 : 1)
    }
    // Vertical keys scroll the stack trace; buttons navigate horizontally.
    if (evt.name === "up") return scroll?.scrollBy(-1)
    if (evt.name === "down") return scroll?.scrollBy(1)
    if (evt.name === "pageup" && scroll) return scroll.scrollBy(-scroll.height)
    if (evt.name === "pagedown" && scroll) return scroll.scrollBy(scroll.height)
    if (evt.name === "home" && scroll) return scroll.scrollTo(0)
    if (evt.name === "end" && scroll) return scroll.scrollTo(scroll.scrollHeight)
    if (evt.name === "q") return exit()
    if (evt.name === "c") return copyReport()
    if (evt.name === "r") return props.reset()
  })

  // Responsive thresholds.
  const contentWidth = () => Math.min(84, Math.max(24, term().width - 4))
  const showSubtext = () => term().height >= 18
  const showFooter = () => term().height >= 20

  return (
    <box
      width={term().width}
      height={term().height}
      backgroundColor={colors().bg}
      flexDirection="column"
      alignItems="center"
    >
      <box width={contentWidth()} flexGrow={1} flexDirection="column" paddingTop={1} paddingBottom={1} gap={1}>
        {/* Headline */}
        <box flexDirection="column" alignItems="center" flexShrink={0}>
          <text attributes={TextAttributes.BOLD} fg={colors().text}>
            Session stopped
          </text>
          <Show when={showSubtext()}>
            <text fg={colors().muted}>Review the error below or restart.</text>
          </Show>
        </box>

        {/* Error message panel */}
        <box
          flexShrink={0}
          border={monochrome() ? [] : true}
          borderStyle="rounded"
          borderColor={colors().error}
          title={monochrome() ? undefined : " Error "}
          backgroundColor={monochrome() ? colors().primary : undefined}
          titleColor={colors().error}
          paddingLeft={2}
          paddingRight={2}
        >
          <text fg={monochrome() ? colors().onPrimary : colors().text}>! {message()}</text>
        </box>

        {/* Actions */}
        <box flexDirection="row" flexWrap="wrap" justifyContent="center" gap={2} rowGap={1} flexShrink={0}>
          <For each={actions}>
            {(action, index) => {
              const isSelected = () => selected() === index()
              const copyColor = () =>
                action.copy
                  ? copyState() === "copied"
                    ? colors().success
                    : copyState() === "failed"
                      ? colors().error
                      : undefined
                  : undefined
              return (
                <box flexDirection="column" alignItems="center" flexShrink={0}>
                  <box
                    onMouseDown={() => setSelected(index())}
                    onMouseUp={() => action.onUse()}
                    backgroundColor={copyColor() ?? (isSelected() ? colors().primary : colors().element)}
                    minWidth={15}
                    alignItems="center"
                    paddingLeft={2}
                    paddingRight={2}
                  >
                    <text
                      attributes={TextAttributes.BOLD}
                      fg={copyColor() || isSelected() ? colors().onPrimary : colors().text}
                    >
                      {action.label()}
                    </text>
                  </box>
                  <text fg={isSelected() ? colors().primary : colors().muted}>{action.key}</text>
                </box>
              )
            }}
          </For>
        </box>

        {/* Stack trace */}
        <box
          flexGrow={1}
          flexBasis={0}
          minHeight={3}
          border={monochrome() ? [] : true}
          borderStyle="rounded"
          borderColor={colors().borderSubtle}
          title={monochrome() ? undefined : " Stack trace "}
          backgroundColor={colors().element}
          titleColor={colors().muted}
          bottomTitle={monochrome() ? undefined : " ↑↓ scroll "}
          bottomTitleAlignment="right"
          paddingLeft={1}
          paddingRight={1}
        >
          <scrollbox
            ref={(element: ScrollBoxRenderable) => (scroll = element)}
            flexGrow={1}
            scrollAcceleration={getScrollAcceleration()}
          >
            <text fg={colors().muted}>{stack()}</text>
          </scrollbox>
        </box>

        {/* Footer */}
        <Show when={showFooter()}>
          <box flexDirection="column" alignItems="center" flexShrink={0}>
            <text fg={colors().muted}>
              {copyState() === "copied"
                ? "Summary copied without the message or stack trace."
                : copyState() === "failed"
                  ? "Clipboard write failed. Try again."
                  : "Check for sensitive information before sharing details."}
            </text>
            <text fg={colors().muted}>Version {app.version}</text>
          </box>
        </Show>
      </box>
    </box>
  )
}
