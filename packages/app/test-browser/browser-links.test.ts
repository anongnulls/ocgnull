import { expect, spyOn, test } from "bun:test"
import { openExternal } from "@/runtime/platform/web"
import { builtins as main } from "../../gui-plugins/src/main"
import { builtins as renderer } from "../../gui-plugins/src/renderer"

test("the web app offers local panels and does not register Electron's browser or updater", () => {
  const ids = renderer.map((entry) => entry.id).sort()
  expect(ids).toEqual(main.map((entry) => entry.id).sort())
  for (const id of ["terminal", "file", "review", "context"]) {
    expect(ids).toContain(id)
    expect(renderer.find((entry) => entry.id === id)?.windowEntry).toBeFunction()
  }
  expect(ids).not.toContain("browser")
  expect(ids).not.toContain("updater")
  expect(ids).toContain("debug")
  expect(main.find((entry) => entry.id === "debug")?.mainEntry).toBeUndefined()
})

test("opening a link uses a separate window without an opener or a referring URL", () => {
  const open = spyOn(window, "open").mockImplementation(() => null)
  try {
    for (const href of ["https://example.invalid/path", "http://localhost:5000/", "mailto:user@example.invalid"]) {
      openExternal(href)
      expect(open).toHaveBeenLastCalledWith(href, "_blank", "noopener,noreferrer")
    }
    for (const href of ["file:///tmp/document", "data:text/html,test", "invalid address", "/relative"]) {
      openExternal(href)
    }
    expect(open).toHaveBeenCalledTimes(3)
  } finally {
    open.mockRestore()
  }
})
