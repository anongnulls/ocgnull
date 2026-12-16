import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { ExitCode, makeHandle, ProcessId } from "effect/process/ChildProcessSpawner"
import { Workspace } from "@opencode/schema/workspace"
import { AbsolutePath, RelativePath } from "@opencode/core/schema"
import { ToolSearch } from "@opencode/core/tool/search"
import { expect } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Effect, Layer, Sink, Stream } from "effect"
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
  AppNodeBuilder.build(LayerNode.group([Tool.node, tools, Location.node, Permission.node, Ripgrep.node]), [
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

const explore = {
  ...toolIdentity,
  agent: Agent.ID.make("explore"),
  id: Tool.CallID.make("search"),
  sessionID: Session.ID.make("ses_search"),
}

it.live("Explore searches in the connected workspace and checks read permission before limiting results", () =>
  Effect.gen(function* () {
    const commands: ChildProcess.Command[] = []
    const remote = Environment.workspace(Workspace.ID.make("wrk_explore"), {
      options: { rg: Effect.succeed("/workspace/bin/rg") },
      spawner: ChildProcessSpawner.make((command) =>
        Effect.sync(() => {
          commands.push(command)
          const paths = commands.length === 3 ? ["notes.txt"] : [".env", "private/hidden.txt", "notes.txt"]
          const rows =
            commands.length === 1
              ? paths
              : paths.map((name) =>
                  JSON.stringify({
                    type: "match",
                    data: {
                      path: { text: name },
                      lines: { text: "needle\n" },
                      line_number: 1,
                      absolute_offset: 0,
                      submatches: [],
                    },
                  }),
                )
          return makeHandle({
            pid: ProcessId(1),
            exitCode: Effect.succeed(ExitCode(0)),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            stdin: Sink.drain,
            stdout: Stream.make(Buffer.from(rows.join("\n") + "\n")),
            stderr: Stream.empty,
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
            unref: Effect.succeed(Effect.void),
          })
        }),
      ),
    })
    const cwd = "/workspace"
    const target = { absolute: AbsolutePath.make(cwd), environment: remote, resource: "." }
    const permission = yield* Permission.Service
    const scope = ToolSearch.scope(target, explore, permission)
    const input = { ...scope, environment: remote, cwd, limit: 1 }
    const rg = yield* Ripgrep.Service
    expect((yield* rg.glob({ ...input, pattern: "**/*" })).map((entry) => entry.path)).toEqual([
      RelativePath.make("notes.txt"),
    ])
    expect((yield* rg.grep({ ...input, pattern: "needle" })).map((match) => match.entry.path)).toEqual([
      RelativePath.make("notes.txt"),
    ])
    const file = { ...target, absolute: AbsolutePath.make(cwd + "/notes.txt"), resource: "notes.txt" }
    const single = yield* rg.grep({
      ...input,
      ...ToolSearch.scope(file, explore, permission, true),
      file: "notes.txt",
      pattern: "needle",
    })
    expect(single[0]?.entry.path).toBe(RelativePath.make("notes.txt"))
    expect(commands).toHaveLength(3)
    for (const command of commands) {
      if (!ChildProcess.isStandardCommand(command)) throw new Error("unexpected pipeline")
      expect(command.command).toBe("/workspace/bin/rg")
      expect(command.options).toMatchObject({ cwd, env: {}, extendEnv: false, stdin: "ignore" })
      expect(command.args).toContain("--no-config")
      expect(command.args).not.toContain("--follow")
    }
    const last = commands[2]
    expect(ChildProcess.isStandardCommand(last) && last.args.at(-1)).toBe("notes.txt")
  }),
)
