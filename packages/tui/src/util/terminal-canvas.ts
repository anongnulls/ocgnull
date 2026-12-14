import type { CliRenderer } from "@opentui/core"
import fs from "node:fs"
import { startOsAppearanceWatcher } from "./os-appearance"

const HEX_RE = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i

export type TerminalCanvasColors = Readonly<{
  bg: string
  fg: string
  bold: string
  cursor: string
  steadyBlockCursor?: boolean
}>

let appliedOscFg: string | undefined
let appliedOscBg: string | undefined
let appliedOscCursor: string | undefined
let appliedSteadyBlock = false
let mode2031Output: CliRenderer["externalOutputMode"] | undefined
let lastColors: TerminalCanvasColors | undefined
let hooksInstalled = false

function isInteractiveTty(): boolean {
  return Boolean(process.stdout.isTTY)
}

function writeOsc(seq: string, output?: CliRenderer["externalOutputMode"]): void {
  if (!seq || !isInteractiveTty()) return
  try {
    // Mini's split footer turns stdout writes into scrollback and drops control sequences.
    if (output === "capture-stdout") fs.writeSync(process.stdout.fd, seq)
    else process.stdout.write(seq)
  } catch {
    // Ignore EPIPE / closed tty during teardown.
  }
}

function ensureLifecycleHooks(): void {
  if (hooksInstalled) return
  hooksInstalled = true
  process.on("exit", () => {
    restoreTerminalCanvas()
    disableMode2031()
  })
  process.on("uncaughtExceptionMonitor", () => {
    restoreTerminalCanvas()
    disableMode2031()
  })
  if (process.platform !== "win32") {
    const installTerminateHook = (sig: "SIGINT" | "SIGTERM" | "SIGHUP", code: number) => {
      const handler = () => {
        const hadOtherListeners = process.listenerCount(sig) > 1
        restoreTerminalCanvas()
        disableMode2031()
        if (!hadOtherListeners) {
          process.off(sig, handler)
          process.exitCode = code
          try {
            process.kill(process.pid, sig)
          } catch {
            process.exit(code)
          }
        }
      }
      process.on(sig, handler)
    }

    installTerminateHook("SIGINT", 130)
    installTerminateHook("SIGTERM", 143)
    installTerminateHook("SIGHUP", 129)

    const onSigtstp = () => {
      const saved = lastColors
      const savedOutput = mode2031Output
      restoreTerminalCanvas()
      disableMode2031()
      lastColors = saved
      mode2031Output = savedOutput
      process.off("SIGTSTP", onSigtstp)
      try {
        process.kill(process.pid, "SIGTSTP")
      } catch {
        process.on("SIGTSTP", onSigtstp)
      }
    }
    process.on("SIGTSTP", onSigtstp)

    process.on("SIGCONT", () => {
      if (!process.listeners("SIGTSTP").includes(onSigtstp)) {
        process.on("SIGTSTP", onSigtstp)
      }
      if (mode2031Output) {
        writeOsc("\x1b[?2031h\x1b[?996n", mode2031Output)
      }
      if (lastColors) {
        appliedOscFg = undefined
        appliedOscBg = undefined
        appliedOscCursor = undefined
        appliedSteadyBlock = false
        applyTerminalCanvas(lastColors)
      }
    })
  }
}

export function enableMode2031(output: CliRenderer["externalOutputMode"] = "passthrough"): void {
  if (!isInteractiveTty()) return
  ensureLifecycleHooks()
  if (mode2031Output) return
  mode2031Output = output
  writeOsc("\x1b[?2031h\x1b[?996n", output)
}

export function disableMode2031(): void {
  if (!mode2031Output) return
  writeOsc("\x1b[?2031l", mode2031Output)
  mode2031Output = undefined
}

type Mode = "light" | "dark"

// OpenTUI infers themeMode from OSC 11. That result can reflect our own
// background, so a direct terminal report always wins over a palette reply.
export function observeAppearance(
  renderer: Pick<CliRenderer, "prependInputHandler" | "removeInputHandler"> &
    Partial<Pick<CliRenderer, "externalOutputMode">>,
  onChange: () => void,
  watch = startOsAppearanceWatcher,
) {
  let terminal: Mode | undefined
  let system: Mode | undefined
  let disposed = false
  let stop: (() => void) | undefined
  const report = (sequence: string) => {
    const mode = sequence === "\x1b[?997;1n" ? "dark" : sequence === "\x1b[?997;2n" ? "light" : undefined
    if (disposed || !mode || mode === terminal) return false
    terminal = mode
    stop?.()
    stop = undefined
    onChange()
    return false
  }
  renderer.prependInputHandler(report)
  enableMode2031(renderer.externalOutputMode)
  stop = watch((mode) => {
    if (disposed || terminal || mode === system) return
    system = mode
    onChange()
  })
  return {
    current: () => terminal ?? system,
    dispose() {
      if (disposed) return
      disposed = true
      renderer.removeInputHandler(report)
      stop?.()
      disableMode2031()
    },
  }
}

/** Set terminal colors for this session without modifying any saved terminal profiles. */
export function applyTerminalCanvas(colors: TerminalCanvasColors): void {
  if (!isInteractiveTty()) return
  ensureLifecycleHooks()
  lastColors = colors

  const nextBg = HEX_RE.test(colors.bg) ? colors.bg.toLowerCase() : undefined
  const nextFg = HEX_RE.test(colors.fg) ? colors.fg.toLowerCase() : undefined
  const nextCursor = HEX_RE.test(colors.cursor) ? colors.cursor.toLowerCase() : undefined
  const nextSteady = colors.steadyBlockCursor !== false

  let seq = ""
  if (nextFg !== appliedOscFg) {
    seq += nextFg ? `\x1b]10;${nextFg}\x07` : "\x1b]110\x07"
    appliedOscFg = nextFg
  }
  if (nextBg !== appliedOscBg) {
    seq += nextBg ? `\x1b]11;${nextBg}\x07` : "\x1b]111\x07"
    appliedOscBg = nextBg
  }
  if (nextCursor !== appliedOscCursor) {
    seq += nextCursor ? `\x1b]12;${nextCursor}\x07` : "\x1b]112\x07"
    appliedOscCursor = nextCursor
  }
  if (nextSteady !== appliedSteadyBlock) {
    seq += nextSteady ? "\x1b[2 q" : "\x1b[0 q"
    appliedSteadyBlock = nextSteady
  }
  writeOsc(seq)
}

/** Restores the terminal emulator's original colors and cursor style without disabling Mode 2031. Safe to call multiple times. */
export function restoreTerminalCanvas(): void {
  lastColors = undefined
  let seq = ""
  if (appliedOscFg !== undefined) {
    seq += "\x1b]110\x07"
    appliedOscFg = undefined
  }
  if (appliedOscBg !== undefined) {
    seq += "\x1b]111\x07"
    appliedOscBg = undefined
  }
  if (appliedOscCursor !== undefined) {
    seq += "\x1b]112\x07"
    appliedOscCursor = undefined
  }
  if (appliedSteadyBlock) {
    seq += "\x1b[0 q"
    appliedSteadyBlock = false
  }
  writeOsc(seq)
}
