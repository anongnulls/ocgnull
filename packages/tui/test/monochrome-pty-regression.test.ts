import { describe, expect, test } from "bun:test"
import type { TerminalColors } from "@opentui/core"
import { generateSystem } from "../src/theme/system"
import { AnsiMonochromeRemapper, remapChildAnsi } from "../src/util/ansi-monochrome"
import {
  applyTerminalCanvas,
  disableMode2031,
  enableMode2031,
  restoreTerminalCanvas,
} from "../src/util/terminal-canvas"

function assertAllSgrGrayscale(output: string) {
  expect(output).not.toMatch(/\x1b\[(?:3[0-7]|4[0-7]|9[0-7]|10[0-7])m/)
  expect(output).not.toMatch(/\x1b\[(?:38|48);5;\d+m/)
  const rgbMatches = [...output.matchAll(/(38|48);2;(\d+);(\d+);(\d+)/g)]
  expect(rgbMatches.length).toBeGreaterThan(0)
  for (const m of rgbMatches) {
    expect(m[2]).toBe(m[3])
    expect(m[3]).toBe(m[4])
  }
}

describe("monochrome PTY & child ANSI regression", () => {
  test("remaps git-diff style ANSI, 24-bit colon/semicolon RGB, and split chunks to pure R==G==B", () => {
    const gitDiffSample = [
      "\x1b[1mdiff --git a/app.ts b/app.ts\x1b[m",
      "\x1b[36m@@ -1,2 +1,2 @@\x1b[m",
      "\x1b[31m-const oldVal = 1;\x1b[m",
      "\x1b[32m+const newVal = 2;\x1b[m",
      "\x1b[38:2::240:60:40;48:2::12:48:90mcolon-rgb\x1b[0m",
      "\x1b[38;2;255;120;0;48;5;196msemi-rgb\x1b[0m",
    ].join("\n")

    const dark = remapChildAnsi(gitDiffSample, "dark", true)
    const light = remapChildAnsi(gitDiffSample, "light", true)
    assertAllSgrGrayscale(dark)
    assertAllSgrGrayscale(light)

    // Passthrough preserves original chromatic SGR when non-monochrome theme is active.
    expect(remapChildAnsi(gitDiffSample, "dark", false)).toBe(gitDiffSample)

    // Streaming PTY remapper handles split ESC and CSI sequences cleanly.
    const remapper = new AnsiMonochromeRemapper()
    const chunks = [
      Buffer.from("prefix \x1b", "utf8"),
      Buffer.from("[38;2;200;40;", "utf8"),
      Buffer.from("40mERR\x1b[39m", "utf8"),
    ]
    const out = Buffer.concat([
      ...chunks.map((c) => remapper.process(c, "dark", true)),
      remapper.flush("dark", true),
    ]).toString("utf8")
    assertAllSgrGrayscale(out)
    expect(out).toContain("ERR\x1b[39m")
  })

  test("generateSystem emits pure monochrome fallback tokens when terminal palette is unknown", () => {
    const unknown: TerminalColors = {
      defaultBackground: null,
      defaultForeground: null,
      cursorColor: null,
      mouseBackground: null,
      mouseForeground: null,
      tekBackground: null,
      tekForeground: null,
      highlightBackground: null,
      highlightForeground: null,
      palette: Array(16).fill(null),
    }

    for (const mode of ["dark", "light"] as const) {
      const { theme } = generateSystem(unknown, mode)
      const tokensToCheck = [
        theme.primary,
        theme.secondary,
        theme.accent,
        theme.error,
        theme.warning,
        theme.success,
        theme.info,
        theme.text,
        theme.textMuted,
        theme.diffAdded,
        theme.diffRemoved,
        theme.syntaxKeyword,
        theme.syntaxString,
        theme.syntaxFunction,
      ]
      for (const rgba of tokensToCheck) {
        const [r, g, b] = rgba.toInts()
        expect(r).toBe(g)
        expect(g).toBe(b)
      }
      const [bgR, bgG, bgB] = theme.selectedListItemText.toInts()
      expect([bgR, bgG, bgB]).toEqual(mode === "dark" ? [0, 0, 0] : [255, 255, 255])
    }
  })

  test("theme switch restores OSC 110/111/112 + DECSCUSR 0 while keeping Mode 2031 active until exit", () => {
    const origIsTty = Object.getOwnPropertyDescriptor(process.stdout, "isTTY")
    const origWrite = process.stdout.write
    const writes: string[] = []

    Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true })
    process.stdout.write = ((chunk: string | Uint8Array) => {
      writes.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"))
      return true
    }) as typeof process.stdout.write

    try {
      enableMode2031()
      applyTerminalCanvas({ bg: "#000000", fg: "#ebebeb", bold: "#ffffff", cursor: "#ffffff" })

      const initialOut = writes.join("")
      expect(initialOut).toContain("\x1b[?2031h\x1b[?996n")
      expect(initialOut).toContain("\x1b]11;#000000\x07")
      expect(initialOut).toContain("\x1b]10;#ebebeb\x07")
      expect(initialOut).toContain("\x1b]12;#ffffff\x07")
      expect(initialOut).toContain("\x1b[2 q")

      // Simulate switching to non-monochrome theme (restores OSC canvas without disabling Mode 2031).
      writes.length = 0
      restoreTerminalCanvas()
      const switchOut = writes.join("")
      expect(switchOut).toContain("\x1b]110\x07")
      expect(switchOut).toContain("\x1b]111\x07")
      expect(switchOut).toContain("\x1b]112\x07")
      expect(switchOut).toContain("\x1b[0 q")
      expect(switchOut).not.toContain("\x1b[?2031l")

      // Simulate switching back to monochrome theme -> OSC canvas re-applies cleanly.
      writes.length = 0
      applyTerminalCanvas({ bg: "#ffffff", fg: "#141414", bold: "#000000", cursor: "#000000" })
      const reapplyOut = writes.join("")
      expect(reapplyOut).toContain("\x1b]11;#ffffff\x07")
      expect(reapplyOut).toContain("\x1b]12;#000000\x07")
      expect(reapplyOut).toContain("\x1b[2 q")

      // Final exit disables Mode 2031 and restores OSC canvas.
      writes.length = 0
      restoreTerminalCanvas()
      disableMode2031()
      const exitOut = writes.join("")
      expect(exitOut).toContain("\x1b]111\x07")
      expect(exitOut).toContain("\x1b[?2031l")
    } finally {
      restoreTerminalCanvas()
      disableMode2031()
      process.stdout.write = origWrite
      if (origIsTty) Object.defineProperty(process.stdout, "isTTY", origIsTty)
      else delete (process.stdout as { isTTY?: boolean }).isTTY
    }
  })
})
