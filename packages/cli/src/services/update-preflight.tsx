/** @jsxImportSource @opentui/solid */
// Split-footer status shown while a freshly launched CLI replaces a
// version-mismatched background service before the TUI attaches.
import { createCliRenderer, parseColor, RGBA, TextAttributes, type CliRenderer } from "@opentui/core"
import { render, useTerminalDimensions } from "@opentui/solid"
import type { Info } from "@opencode/tui/config"
import type { statusTheme } from "@opencode/tui/util/status-theme"
import { OPENCODE_VERSION } from "../version"
import "@opencode/tui/component/spinner-renderable"
import { SPINNER_FRAMES } from "@opencode/tui/component/spinner"
import { setTimeout } from "node:timers/promises"
import { batch, createEffect, createMemo, createSignal, Index, on, onCleanup, onMount, Show, untrack } from "solid-js"

const stages = ["Keeping your session safe", "Starting the new background service", "Loading the workspace"] as const
const stageFloor = 480
const transitionDuration = 420
const completionHold = 650

export type Handle = {
  readonly begin: (from?: string) => boolean
  readonly loading: () => void
  readonly finish: () => Promise<undefined>
  readonly fail: (message: string) => Promise<void>
  readonly close: () => Promise<void>
}

type GetTheme = () => Promise<Info["theme"]>

export const make = (getTheme: GetTheme): Handle => {
  let session: Promise<Session | undefined> | undefined
  return {
    begin: (from) => {
      if (!process.stdout.isTTY || !process.stdin.isTTY) return false
      session ??= open(getTheme, from).catch(() => {
        process.stderr.write("Restarting background server (version mismatch)...\n")
        return undefined
      })
      return true
    },
    loading: () => {
      void session?.then((active) => active?.loading())
    },
    finish: async () => {
      const active = await session
      return active?.finish()
    },
    fail: async (message) => {
      const active = await session
      await active?.fail(message)
    },
    close: async () => {
      const active = await session
      await active?.close()
    },
  }
}

type Session = {
  readonly loading: () => Promise<void>
  readonly finish: () => Promise<undefined>
  readonly fail: (message: string) => Promise<void>
  readonly close: () => Promise<void>
}

async function open(getTheme: GetTheme, from?: string): Promise<Session> {
  const [{ statusTheme }, selection] = await Promise.all([import("@opencode/tui/util/status-theme"), getTheme()])
  const [active, setActive] = createSignal(0)
  const [outcome, setOutcome] = createSignal<"running" | "success" | "failure">("running")
  const [failure, setFailure] = createSignal("")
  const [animating, setAnimating] = createSignal(true)
  let resolveOutcome: (() => void) | undefined
  const renderer = await createCliRenderer({
    stdin: process.stdin,
    useMouse: false,
    autoFocus: false,
    openConsoleOnError: false,
    exitOnCtrlC: false,
    screenMode: "split-footer",
    footerHeight: 4,
    targetFps: 60,
    useKittyKeyboard: {},
    consoleOptions: {
      keyBindings: [{ name: "y", ctrl: true, action: "copy-selection" }],
    },
    externalOutputMode: "capture-stdout",
    consoleMode: "disabled",
  })
  try {
    const theme = await statusTheme(renderer, selection)
    await render(
      () => (
        <UpdateFooter
          theme={theme}
          from={from}
          active={active}
          outcome={outcome}
          failure={failure}
          animating={animating}
          renderer={renderer}
          onOutcomeSettled={() => resolveOutcome?.()}
        />
      ),
      renderer,
    )
  } catch (error) {
    if (!renderer.isDestroyed) renderer.destroy()
    await renderer.closed
    throw error
  }
  let shownAt = performance.now()
  const waitForStage = async () => {
    const remaining = stageFloor - (performance.now() - shownAt)
    if (remaining > 0) await setTimeout(remaining)
  }
  const advance = async (stage: number) => {
    await waitForStage()
    if (outcome() !== "running") return
    setActive(stage)
    shownAt = performance.now()
  }
  // Service.start currently exposes only its start boundary, so this first
  // transition is time-based. Finer lifecycle callbacks remain follow-up work.
  const auto = advance(1)
  const transitionTo = async (next: "success" | "failure", hold: number) => {
    const settled = Promise.withResolvers<void>()
    resolveOutcome = settled.resolve
    setOutcome(next)
    const completed = await Promise.race([
      settled.promise.then(() => true),
      setTimeout(transitionDuration + 500).then(() => false),
    ])
    resolveOutcome = undefined
    setAnimating(false)
    if (completed) await setTimeout(hold)
  }
  let closing: Promise<void> | undefined
  const close = () =>
    (closing ??= (async () => {
      setAnimating(false)
      // closed rejects when the terminal is gone or the final flush times out; nothing is left to restore.
      if (renderer.isDestroyed) return renderer.closed.catch(() => {})
      renderer.pause()
      await Promise.race([renderer.idle(), setTimeout(500)])
      renderer.destroy()
      await renderer.closed.catch(() => {})
    })())
  let loading: Promise<void> | undefined
  const load = () =>
    (loading ??= (async () => {
      await auto
      await advance(2)
    })())
  let settled: Promise<void> | undefined
  const settle = (task: () => Promise<void>) => (settled ??= task())
  return {
    loading: load,
    finish: async () => {
      await settle(async () => {
        await load()
        await waitForStage()
        await transitionTo("success", completionHold)
      })
      await close()
      return undefined
    },
    fail: (message) =>
      settle(async () => {
        setFailure(message)
        await transitionTo("failure", 250)
        await close()
      }),
    close,
  }
}

const sweepBlend = 8

type Theme = Awaited<ReturnType<typeof statusTheme>>
type Tone = "accent" | "secondary" | "error" | "muted" | "success" | "text"
type Cell = { readonly char: string; readonly tone: Tone; readonly bold?: boolean; readonly brightness?: number }
const styled = (text: string, tone: Tone, bold?: boolean): Cell[] =>
  Array.from(text).map((char) => ({ char, tone, bold }))
const phrase = (...segments: ReadonlyArray<readonly [string, Tone, boolean?]>): Cell[] =>
  segments.flatMap((segment, index) => [
    ...(index > 0 ? styled(" ", "muted") : []),
    ...styled(segment[0], segment[1], segment[2]),
  ])

// Store semantic tones in the animation so a live appearance change repaints
// both halves of a transition, including cells from the previous stage.
function cellStyle(cell: Cell, theme: ReturnType<Theme>) {
  const { footer } = theme
  const attributes = cell.bold ? TextAttributes.BOLD : TextAttributes.NONE
  if (theme.monochrome && cell.tone === "error") {
    return { fg: parseColor(footer.actionFocusedText), bg: parseColor(footer.actionFocusedBg), attributes }
  }
  if (theme.monochrome && cell.tone === "success") {
    return { fg: parseColor(footer.text), bg: parseColor(footer.surface), attributes }
  }
  const tone =
    cell.tone === "accent"
      ? footer.question
      : cell.tone === "secondary"
        ? footer.actionSecondaryText
        : footer[cell.tone]
  const target = parseColor(tone)
  const amount = cell.brightness ?? 1
  if (amount === 1) return { fg: target, attributes }
  if (theme.monochrome) {
    const fg = amount < 0.3 ? footer.muted : amount < 0.7 ? footer.actionSecondaryText : tone
    return { fg: parseColor(fg), attributes }
  }
  const dim = parseColor(footer.muted)
  const mix = (a: number, b: number) => a + (b - a) * amount
  return {
    fg: RGBA.fromValues(mix(dim.r, target.r), mix(dim.g, target.g), mix(dim.b, target.b)),
    attributes,
  }
}

type CellTransition = { from: Cell[]; to: Cell[]; done?: () => void }

function createTransition(render: (transition: CellTransition, progress: number) => Cell[]) {
  const [state, setState] = createSignal<{ from: Cell[]; to: Cell[]; done?: () => void } | undefined>()
  const [progress, setProgress] = createSignal(0)
  let elapsed = 0
  const cells = createMemo(() => {
    const transition = state()
    if (!transition) return undefined
    return render(transition, progress())
  })
  return {
    start(from: Cell[], to: Cell[], done?: () => void) {
      elapsed = 0
      setProgress(0)
      setState({ from, to, done })
    },
    tick(deltaTime: number) {
      const transition = state()
      if (!transition) return
      elapsed = Math.min(transitionDuration, elapsed + deltaTime)
      setProgress(elapsed / transitionDuration)
      if (elapsed < transitionDuration) return
      setState(undefined)
      transition.done?.()
    },
    cells,
    progress,
  }
}

const createSweep = () =>
  createTransition((transition, progress) => {
    const length = Math.max(transition.from.length, transition.to.length)
    const front = smoothstep(progress) * (length + 2 * sweepBlend) - sweepBlend
    return Array.from({ length }, (_, index) => {
      const passed = Math.max(0, Math.min(1, (front - index) / sweepBlend))
      const brightness = smoothstep(Math.abs(passed * 2 - 1))
      const cell = (passed >= 0.5 ? transition.to[index] : transition.from[index]) ?? {
        char: " ",
        tone: "text" as const,
      }
      return { ...cell, brightness }
    })
  })

const createFade = () =>
  createTransition((transition, progress) => {
    const entering = progress >= 0.5
    const brightness = smoothstep(entering ? progress * 2 - 1 : 1 - progress * 2)
    return (entering ? transition.to : transition.from).map((cell) => ({
      ...cell,
      brightness,
    }))
  })

const smoothstep = (value: number) => value * value * (3 - 2 * value)
const frameDone = Promise.resolve()

export function UpdateFooter(props: {
  theme: Theme
  from?: string
  active: () => number
  outcome: () => "running" | "success" | "failure"
  failure: () => string
  animating: () => boolean
  renderer: CliRenderer
  onOutcomeSettled: () => void
}) {
  function CellLine(line: { cells: ReadonlyArray<Cell> }) {
    return (
      <text truncate>
        <Index each={line.cells}>{(cell) => <span style={cellStyle(cell(), props.theme())}>{cell().char}</span>}</Index>
      </text>
    )
  }

  const term = useTerminalDimensions()
  const [position, setPosition] = createSignal(0)
  const [pulse, setPulse] = createSignal(0)
  const headerFade = createFade()
  const statusSweep = createSweep()
  const runningHeader = () =>
    phrase(
      ["Updating service", "text", true],
      ...(props.from
        ? ([
            ["from", "muted"],
            [props.from, "secondary"],
          ] as const)
        : []),
      ["to", "muted"],
      [OPENCODE_VERSION, "accent"],
    )
  const completedHeader = phrase(["Service updated", "text", true], ["to", "muted"], [OPENCODE_VERSION, "accent"])
  const pausedHeader = phrase(["Update paused", "text", true])
  const outcomeStatus = () =>
    props.outcome() === "success"
      ? [...styled("✓", "success"), ...styled(" Ready", "text")]
      : [...styled("!", "error"), ...styled(" " + props.failure(), "text")]
  let previousStage: string = stages[props.active()]
  createEffect(
    on(props.active, (index) => {
      if (props.outcome() !== "running") return
      const next = stages[index]
      if (next === previousStage) return
      statusSweep.start(styled(previousStage, "text"), styled(next, "text"))
      previousStage = next
    }),
  )
  createEffect(
    on(
      props.outcome,
      (outcome) => {
        if (outcome === "running") return
        const visibleStatus = untrack(statusSweep.cells) ?? styled(previousStage, "text")
        headerFade.start(runningHeader(), outcome === "success" ? completedHeader : pausedHeader)
        statusSweep.start([...styled("  ", "text"), ...visibleStatus], outcomeStatus(), props.onOutcomeSettled)
      },
      { defer: true },
    ),
  )
  const header = createMemo(
    () =>
      headerFade.cells() ??
      (props.outcome() === "success"
        ? completedHeader
        : props.outcome() === "failure"
          ? pausedHeader
          : runningHeader()),
  )
  const rail = createMemo(() => {
    const width = Math.max(0, Math.min(30, term().width - 39))
    if (width === 0) return []
    const filled = Math.round(position() * width)
    const glowRadius = 6
    const span = Math.max(1, filled + glowRadius * 2)
    const center = pulse() * span - glowRadius
    const success = props.outcome() === "success"
    const completion = smoothstep(headerFade.progress())
    return Array.from({ length: width }, (_, index) => {
      const active = success || index < filled
      const intensity = Math.max(0, 1 - Math.abs(index - center) / glowRadius) ** 2
      return {
        char: active ? "━" : "·",
        tone: active ? ("accent" as const) : ("muted" as const),
        brightness: success ? intensity + (1 - intensity) * completion : intensity,
      }
    })
  })

  onMount(() => {
    let value = 0
    let velocity = 0
    let phase = 0
    const frame = (deltaTime: number) => {
      if (!props.animating()) return frameDone
      const elapsed = Math.min(0.032, deltaTime / 1_000)
      const stiffness = 110
      const damping = 2 * Math.sqrt(stiffness)
      const target = props.outcome() === "success" ? 1 : (props.active() + 1) / stages.length
      velocity += (stiffness * (target - value) - damping * velocity) * elapsed
      value += velocity * elapsed
      phase = (phase + deltaTime / 900) % 1
      batch(() => {
        setPosition(Math.max(0, Math.min(1, value)))
        setPulse(phase)
      })
      headerFade.tick(deltaTime)
      statusSweep.tick(deltaTime)
      return frameDone
    }
    props.renderer.setFrameCallback(frame)
    onCleanup(() => props.renderer.removeFrameCallback(frame))
  })

  return (
    <box
      width="100%"
      height={4}
      backgroundColor={props.theme().background}
      flexDirection="row"
      gap={1}
      paddingLeft={1}
      live={props.animating()}
    >
      <box flexDirection="column" flexGrow={1} overflow="hidden">
        <CellLine cells={header()} />
        <Show
          when={props.outcome() === "running"}
          fallback={<CellLine cells={statusSweep.cells() ?? outcomeStatus()} />}
        >
          <box flexDirection="row" gap={1}>
            <spinner frames={SPINNER_FRAMES} interval={80} color={props.theme().footer.question} />
            <CellLine cells={statusSweep.cells() ?? styled(stages[props.active()], "text")} />
          </box>
        </Show>
        <box flexDirection="row" gap={1}>
          <CellLine cells={rail()} />
          <text fg={props.theme().footer.muted}>
            {props.outcome() === "success" ? stages.length : props.active() + 1}/{stages.length}
          </text>
        </box>
      </box>
    </box>
  )
}

export * as UpdatePreflight from "./update-preflight"
