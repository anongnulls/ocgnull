/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { testRender } from "@opentui/solid"
import { ErrorComponent } from "../src/component/error-component"
import { ExitProvider } from "../src/context/exit"
import { TestTuiContexts } from "./fixture/tui-environment"

test.each(["light", "dark"] as const)("the %s fallback crash screen keeps details local", async (mode) => {
  let copied = ""
  const error = new Error("Example failure")
  error.stack = "Example stack"
  const setup = await testRender(
    () => (
      <TestTuiContexts
        clipboard={{
          read: async () => undefined,
          write: async (value) => {
            copied = value
          },
        }}
      >
        <ExitProvider exit={() => {}}>
          <ErrorComponent mode={mode} error={error} reset={() => {}} />
        </ExitProvider>
      </TestTuiContexts>
    ),
    { width: 90, height: 24 },
  )
  try {
    setup.renderer.start()
    await setup.waitForFrame((frame) => frame.includes("Example stack"))
    expect(setup.captureCharFrame()).toContain("! Example failure")
    expect(setup.captureCharFrame()).not.toMatch(/GitHub|ocgnull|opencode|[╭╮╰╯│─]/i)
    setup.mockInput.pressKey("c")
    await setup.waitForFrame((frame) => frame.includes("Summary copied"))
    expect(copied).toContain("version test")
    expect(copied).not.toContain("Example")
  } finally {
    setup.renderer.destroy()
  }
})
