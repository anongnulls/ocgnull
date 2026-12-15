/** @jsxImportSource @opentui/solid */
import { test, expect } from "bun:test"
import { createTestRenderer } from "@opentui/core/testing"
import { render } from "@opentui/solid"
import { statusTheme } from "@opencode/tui/util/status-theme"
import { UpdateFooter } from "../src/services/update-preflight"

for (const mode of ["dark", "light"] as const) {
  for (const outcome of ["running", "success", "failure"] as const) {
    test(`service restart uses the ${mode} theme when ${outcome}`, async () => {
      await using app = await createTestRenderer({ width: 80, height: 4 })
      const theme = await statusTheme(app.renderer, { mode })
      await render(
        () => (
          <UpdateFooter
            theme={theme}
            from="1.0"
            active={() => 2}
            outcome={() => outcome}
            failure={() => "Service failed"}
            animating={() => false}
            renderer={app.renderer}
            onOutcomeSettled={() => {}}
          />
        ),
        app.renderer,
      )
      await app.renderOnce()
      const text = app.captureCharFrame()
      expect(text).toContain(
        outcome === "running" ? "Updating service from 1.0" : outcome === "success" ? "✓ Ready" : "! Service failed",
      )
      if (outcome === "running") expect(text).toContain("Loading the workspace")
      const ground = mode === "dark" ? 0 : 255
      const peak = 255 - ground
      const ink = mode === "dark" ? [255, 235, 176, 120] : [0, 20, 82, 115]
      for (const { spans } of app.captureSpans().lines) {
        for (const span of spans) {
          const mark = span.text.trim()
          const fill = mark === "!" ? peak : mark === "✓" ? (mode === "dark" ? 13 : 245) : ground
          expect(span.bg.toInts()).toEqual([fill, fill, fill, 255])
          if (!mark) continue
          const [r, g, b] = span.fg.toInts()
          expect([r, g, b]).toEqual([r, r, r])
          expect(mark === "!" ? [ground] : ink).toContain(r)
        }
      }
    })
  }
}

test("the restart footer repaints on a terminal mode change and detaches on close", async () => {
  const app = await createTestRenderer({ width: 80, height: 4 })
  let receive!: (sequence: string) => boolean
  let removed = false
  app.renderer.prependInputHandler = (handler) => {
    receive = handler
  }
  app.renderer.removeInputHandler = (handler) => {
    if (handler === receive) removed = true
  }
  try {
    const theme = await statusTheme(app.renderer, undefined)
    await render(
      () => (
        <UpdateFooter
          theme={theme}
          active={() => 0}
          outcome={() => "running"}
          failure={() => ""}
          animating={() => false}
          renderer={app.renderer}
          onOutcomeSettled={() => {}}
        />
      ),
      app.renderer,
    )
    for (const light of [false, true, false]) {
      receive(light ? "\x1b[?997;2n" : "\x1b[?997;1n")
      await app.renderOnce()
      const expected = light ? 255 : 0
      expect(app.captureCharFrame()).toContain("Keeping your session safe")
      expect(app.captureSpans().lines[0].spans[0].bg.toInts()).toEqual([expected, expected, expected, 255])
    }
  } finally {
    await app.dispose()
  }
  expect(removed).toBe(true)
})

test("a saved color theme retains its own restart footer colors", async () => {
  await using app = await createTestRenderer({ width: 80, height: 4 })
  app.renderer.getPalette = async () => ({
    palette: [],
    defaultForeground: "#f0e2d4",
    defaultBackground: "#1e2030",
    cursorColor: null,
    mouseForeground: null,
    mouseBackground: null,
    tekForeground: null,
    tekBackground: null,
    highlightBackground: null,
    highlightForeground: null,
  })
  const theme = await statusTheme(app.renderer, { name: "catppuccin" })
  await render(
    () => (
      <UpdateFooter
        theme={theme}
        active={() => 0}
        outcome={() => "running"}
        failure={() => ""}
        animating={() => false}
        renderer={app.renderer}
        onOutcomeSettled={() => {}}
      />
    ),
    app.renderer,
  )
  await app.renderOnce()
  expect(
    app.captureSpans().lines.some((line) =>
      line.spans.some((span) => {
        const [r, g, b] = span.fg.toInts()
        return span.text.trim() && (r !== g || g !== b)
      }),
    ),
  ).toBe(true)
})
