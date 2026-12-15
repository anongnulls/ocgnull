import { expect, test } from "bun:test"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { createAppFixture } from "./fixture/app"
import { tmpdir } from "./fixture/fixture"

test("a local file URL plugin updates its keyboard command when a helper changes", async () => {
  await using root = await tmpdir()
  const directory = path.join(root.path, "local plugin")
  const helper = path.join(directory, "label.ts")
  await Bun.write(helper, 'export const label = "before"')
  await Bun.write(
    path.join(directory, "tui.ts"),
    `import { Plugin } from "@opencode/plugin/tui"
    import { label } from "./label"
    export default Plugin.define({
      id: "fixture.local",
      setup(context) {
        context.keymap.layer(() => ({
          commands: [{
            id: "fixture.local.run",
            title: "Run local command",
            bind: "f9",
            run: () => context.ui.toast.show({ message: "Command ran " + label }),
          }],
        }))
        context.ui.toast.show({ message: "Plugin ready " + label })
      },
    })`,
  )

  await using app = await createAppFixture({
    config: { animations: false, plugins: [pathToFileURL(directory).href] },
  })
  await app.waitForFrame((frame) => frame.includes("Plugin ready before"))
  app.mockInput.pressKey("F9")
  await app.waitForFrame((frame) => frame.includes("Command ran before"))

  await Bun.write(helper, 'export const label = "after"')
  await app.waitForFrame((frame) => frame.includes("Plugin ready after"))
  app.mockInput.pressKey("F9")
  const frame = await app.waitForFrame((frame) => frame.includes("Command ran after"))
  expect(frame).not.toContain("Command ran before")
})
