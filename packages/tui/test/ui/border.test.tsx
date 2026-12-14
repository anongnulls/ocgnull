/** @jsxImportSource @opentui/solid */
import { testRender } from "@opentui/solid"
import { expect, test } from "bun:test"
import { ConfigProvider, resolve, type Info, type Interface } from "../../src/config"
import { Keymap } from "../../src/context/keymap"
import { ThemeProvider, useThemes } from "../../src/context/theme"
import { SessionQuestion } from "../../src/routes/session/permission"
import { emptyThemeSource } from "../fixture/fixture"
import { TestTuiContexts } from "../fixture/tui-environment"

test("the permission prompt changes its accent with the theme and keeps the selected answer", async () => {
  const settings: Info = {}
  const service: Interface = {
    get: async () => settings,
    update: async (change) => {
      change(settings)
      return settings
    },
  }
  const config = resolve(settings, { terminalSuspend: true, environment: {} })
  let themes!: ReturnType<typeof useThemes>
  const answers: string[] = []
  function Question() {
    themes = useThemes()
    return (
      <SessionQuestion
        instance="test"
        title="Continue?"
        body={<text>Review this change</text>}
        options={{ yes: "Yes", no: "No" }}
        onSelect={(answer) => answers.push(answer)}
      />
    )
  }
  const app = await testRender(
    () => (
      <TestTuiContexts>
        <ConfigProvider config={config} service={service}>
          <ThemeProvider mode="dark" source={emptyThemeSource}>
            <Keymap.Provider>
              <Question />
            </Keymap.Provider>
          </ThemeProvider>
        </ConfigProvider>
      </TestTuiContexts>
    ),
    { width: 80, height: 15 },
  )

  async function checkPrompt(bar: "▎" | "┃", selected: "Yes" | "No") {
    await app.renderOnce()
    const frame = app.captureCharFrame()
    expect(frame).toContain("Continue?")
    expect(frame).toContain(bar)
    expect(frame).not.toContain(bar === "▎" ? "┃" : "▎")
    const option = app
      .captureSpans()
      .lines.flatMap((line) => line.spans)
      .find((span) => span.text.trim() === selected)
    if (bar === "┃") {
      expect(option?.fg.toInts()).toEqual(themes.current.text.action.primary.focused.toInts())
      expect(option?.bg.toInts()).toEqual(themes.current.background.action.primary.focused.toInts())
      return
    }
    const ink = themes.mode() === "dark" ? 0 : 255
    expect(option?.fg.toInts()).toEqual([ink, ink, ink, 255])
    expect(option?.bg.toInts()).toEqual([255 - ink, 255 - ink, 255 - ink, 255])
  }

  try {
    await checkPrompt("▎", "Yes")
    const initial = themes.selected
    expect(themes.mode()).toBe("dark")
    app.mockInput.pressArrow("right")
    expect(themes.setMode("light")).toBeTrue()
    await checkPrompt("▎", "No")
    expect(themes.mode()).toBe("light")
    expect(themes.set("gruvbox")).toBeTrue()
    await checkPrompt("┃", "No")
    expect(settings.theme?.name).toBe("gruvbox")
    expect(themes.set(initial)).toBeTrue()
    await checkPrompt("▎", "No")
    expect(settings.theme).toMatchObject({ name: initial, mode: "light" })
    app.mockInput.pressEnter()
    expect(answers).toEqual(["no"])
  } finally {
    app.renderer.destroy()
  }
})
