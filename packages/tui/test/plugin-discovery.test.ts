import { expect, test } from "bun:test"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import { discoverPluginTargets, localPluginDirectories, mergePluginTargets } from "../src/plugin/discovery"
import { tmpdir } from "./fixture/fixture"

test("discovers project plugins only with explicit permission in the current directory", async () => {
  await using tmp = await tmpdir()
  const global = path.join(tmp.path, "config")
  const cwd = path.join(tmp.path, "repo", "package")
  const configured = path.join(global, "plugins", "configured")
  const project = path.join(cwd, ".ocgnull", "plugins", "project")
  const parent = path.join(cwd, "..", ".ocgnull", "plugins", "parent")
  const unrelated = path.join(cwd, ".opencode", "plugins", "unrelated")
  for (const dir of [configured, project, parent, unrelated]) await mkdir(dir, { recursive: true })

  const previous = process.env.OCGNULL_ALLOW_PROJECT_PLUGINS
  const discover = () => localPluginDirectories(cwd, global).then(discoverPluginTargets)
  try {
    delete process.env.OCGNULL_ALLOW_PROJECT_PLUGINS
    expect(await discover()).toEqual([configured])
    process.env.OCGNULL_ALLOW_PROJECT_PLUGINS = "1"
    expect(await discover()).toEqual([configured, project])
  } finally {
    if (previous === undefined) delete process.env.OCGNULL_ALLOW_PROJECT_PLUGINS
    else process.env.OCGNULL_ALLOW_PROJECT_PLUGINS = previous
  }
})

test("deduplicates equivalent local plugin targets while retaining the final source", () => {
  const directory = "/project"
  const discovered = { entry: "/project/.ocgnull/plugins/example", install: true, optional: true }
  const server = { entry: "./.ocgnull/plugins/example", install: false, optional: true }

  expect(mergePluginTargets([discovered, server], directory)).toEqual([server])
})

test("preserves the first target position when a later source overrides it", () => {
  const first = { entry: "example", install: true, optional: true }
  const other = { entry: "other", install: true, optional: true }
  const configured = { entry: { package: "example", options: { enabled: true } }, install: true, optional: false }

  expect(mergePluginTargets([first, other, configured], "/project")).toEqual([configured, other])
})
