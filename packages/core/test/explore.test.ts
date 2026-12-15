import { expect } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Effect, Layer } from "effect"
import { Agent } from "@opencode/core/agent"
import { Config } from "@opencode/core/config"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Environment } from "@opencode/core/environment/index"
import { FileAccess } from "@opencode/core/file-access"
import { Flag } from "@opencode/core/flag"
import { InstructionDiscovery } from "@opencode/core/instruction-discovery"
import { Location } from "@opencode/core/location"
import { Permission } from "@opencode/core/permission"
import { Ripgrep } from "@opencode/core/ripgrep"
import { Session } from "@opencode/core/session"
import { SessionInstructions } from "@opencode/core/session/instructions"
import { Skill } from "@opencode/core/skill"
import { Tool } from "@opencode/core/tool"
import { GlobTool } from "@opencode/core/tool/plugin/glob"
import { GrepTool } from "@opencode/core/tool/plugin/grep"
import { ReadTool } from "@opencode/core/tool/plugin/read"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { tempLocationLayer } from "./fixture/location"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"
import { permissionLayer } from "./lib/permission"
import { executeTool, registerToolPlugin, toolIdentity } from "./lib/tool"

const readable = (input: Permission.AssertInput) =>
  input.resources.every((name) => name !== ".env" && !name.startsWith("private/"))
const tools = makeLocationNode({
  name: "test/explore-tools",
  layer: Layer.effectDiscard(
    Effect.all([
      registerToolPlugin(GlobTool.Plugin),
      registerToolPlugin(GrepTool.Plugin),
      registerToolPlugin(ReadTool.Plugin),
    ]),
  ),
  deps: [
    Tool.node,
    Config.node,
    Environment.node,
    FileAccess.node,
    Flag.node,
    Location.node,
    Permission.node,
    Ripgrep.node,
    Skill.node,
    SessionInstructions.node,
    InstructionDiscovery.node,
  ],
})

const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Tool.node, tools, Location.node]), [
    Config.node.replace(Config.testLayer()),
    Location.node.replace(tempLocationLayer),
    Permission.node.replace(
      permissionLayer({
        allows: (input) => Effect.succeed(readable(input)),
        assert: (input) => {
          if (input.action === "external_directory" || (input.action === "read" && !readable(input)))
            return Effect.fail(
              new Permission.BlockedError({ permission: input.action, resources: input.resources, rules: [] }),
            )
          return Effect.void
        },
      }),
    ),
  ]),
)

for (const name of ["explore", "build"]) {
  const agent = Agent.ID.make(name)
  it.live(`${name} reads and searches local files without following protected or outside aliases`, () =>
    Effect.gen(function* () {
      const { directory } = yield* Location.Service
      const outside = yield* tmpdirScoped()
      yield* Effect.promise(async () => {
        await fs.writeFile(path.join(directory, "notes.txt"), "needle\n")
        await fs.writeFile(path.join(directory, ".env"), "needle\n")
        await fs.mkdir(path.join(directory, "private"))
        await fs.writeFile(path.join(directory, "private", "other.txt"), "needle\n")
        await fs.symlink("private", path.join(directory, "inside"))
        await fs.writeFile(path.join(outside.path, "other.txt"), "needle\n")
        await fs.symlink(outside.path, path.join(directory, "alias"))
      })
      const registry = yield* Tool.Service
      const call = (name: string, input: unknown) =>
        executeTool(registry, {
          ...toolIdentity,
          agent,
          sessionID: Session.ID.make("ses_explore"),
          call: { type: "tool-call", name, input, id: `call-${name}` },
        })

      expect(yield* call("read", { path: "notes.txt" })).toMatchObject({ status: "completed" })
      expect(yield* call("glob", { pattern: "**/*.txt" })).toMatchObject({
        status: "completed",
        output: [{ path: "notes.txt" }],
      })
      for (const root of [".", "notes.txt"]) {
        expect(yield* call("grep", { path: root, pattern: "needle" })).toMatchObject({
          status: "completed",
          output: [{ entry: { path: "notes.txt" }, line: 1 }],
        })
      }
      for (const root of ["private", "inside"]) {
        expect(yield* call("grep", { path: root, pattern: "needle" })).toMatchObject({
          status: "completed",
          output: [],
        })
      }
      expect(yield* call("grep", { path: "inside/other.txt", pattern: "needle" })).toMatchObject({ status: "error" })
      expect(yield* call("read", { path: "alias/other.txt" })).toMatchObject({ status: "error" })
      expect(yield* call("grep", { path: "alias", pattern: "needle" })).toMatchObject({ status: "error" })
    }),
  )
}
