import fs from "fs/promises"
import path from "path"
import { describe, expect } from "bun:test"
import { Context, Effect, Layer } from "effect"
import type { ChildProcess } from "effect/process"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { AppProcess } from "@opencode/util/process"
import { Config } from "@opencode/core/config"
import { Environment } from "@opencode/core/environment/index"
import { FileAccess } from "@opencode/core/file-access"
import { FileMutation } from "@opencode/core/file-mutation"
import { FileWrite } from "@opencode/core/file-write"
import { Flag } from "@opencode/core/flag"
import { Formatter } from "@opencode/core/formatter"
import { Location } from "@opencode/core/location"
import { Permission } from "@opencode/core/permission"
import { Session } from "@opencode/core/session"
import { Tool } from "@opencode/core/tool"
import { PatchTool } from "@opencode/core/tool/plugin/patch"
import { WriteTool } from "@opencode/core/tool/plugin/write"
import { hostEnvironmentLayer } from "./fixture/environment"
import { elsewhere } from "./fixture/target-environment"
import { withTempDir } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"
import { executeTool, registerToolPlugin, toolIdentity } from "./lib/tool"

const fileToolsNode = makeLocationNode({
  name: "test/formatter-target-environment-plugins",
  layer: Layer.effectDiscard(
    Effect.all([registerToolPlugin(WriteTool.Plugin), registerToolPlugin(PatchTool.Plugin)], { discard: true }),
  ),
  deps: [
    Config.node,
    Environment.node,
    FileAccess.node,
    FileMutation.node,
    FileWrite.node,
    Flag.node,
    Formatter.node,
    Location.node,
    Permission.node,
    Tool.node,
  ],
})

const sessionID = Session.ID.make("ses_formatter_target_environment_test")
const it = testEffect(Layer.succeed(Flag.Overrides, undefined))

const execute = (registry: Tool.Interface, name: string, input: unknown) =>
  executeTool(registry, {
    sessionID,
    ...toolIdentity,
    call: { type: "tool-call", id: `call-${name}`, name, input },
  })

// Writes notes.md and then patches it, with a formatter configured that appends to the file it is given, and
// reports every process the server started. The formatter's process still really runs, so a formatted file shows it.
const run = (other: ReturnType<typeof elsewhere>, mode: "append" | "replace" | "fallback" = "append") => {
  const started: ChildProcess.Command[] = []
  return Effect.gen(function* () {
    const formatter = yield* Formatter.Service
    const location = yield* Location.Service
    yield* formatter.transform((editor) => {
      if (mode === "fallback") {
        editor.set({
          name: "failed-save",
          extensions: [".md"],
          enabled: Effect.succeed([
            process.execPath,
            "-e",
            "const fs = require('fs'), file = process.argv.at(-1), tmp = file + '.tmp'; fs.writeFileSync(tmp, fs.readFileSync(file, 'utf8') + 'first\\n'); fs.renameSync(tmp, file); process.exit(1)",
            "$FILE",
          ]),
        })
        editor.set({
          name: "project",
          extensions: [".md"],
          project: { tmp: location.directory, workspace: location.directory },
          enabled: Effect.die("unexpected post-save project fallback"),
        })
      }
      editor.set({
        name: "append",
        extensions: [".md"],
        enabled: Effect.succeed([
          process.execPath,
          "-e",
          mode === "replace"
            ? "const fs = require('fs'), file = process.argv.at(-1), tmp = file + '.tmp'; fs.writeFileSync(tmp, fs.readFileSync(file, 'utf8') + 'formatted\\n'); fs.renameSync(tmp, file)"
            : "require('fs').appendFileSync(process.argv.at(-1), 'formatted\\n')",
          "$FILE",
        ]),
      })
    })
    const registry = yield* Tool.Service
    expect(yield* execute(registry, "write", { path: "notes.md", content: "one\n" })).toMatchObject({
      status: "completed",
    })
    expect(
      yield* execute(registry, "patch", {
        patchText: "*** Begin Patch\n*** Update File: notes.md\n@@\n-one\n+two\n*** End Patch",
      }),
    ).toMatchObject({ status: "completed" })
    return started
  }).pipe(
    Effect.provide(
      AppNodeBuilder.build(LayerNode.group([Tool.node, Formatter.node, Location.node, fileToolsNode]), [
        ...other.replacements,
        AppProcess.node.replace(
          Layer.effect(
            AppProcess.Service,
            Effect.gen(function* () {
              const processes = yield* AppProcess.Service
              return AppProcess.Service.of({
                ...processes,
                run: (command, options) =>
                  Effect.sync(() => started.push(command)).pipe(Effect.andThen(processes.run(command, options))),
              })
            }),
          ).pipe(Layer.provide(LayerNode.compile(AppProcess.node))),
        ),
        Config.node.replace(Config.testLayer()),
      ]),
    ),
  )
}

describe("formatter", () => {
  it.live("uses the surviving patch name for a trusted formatter and reports rejected replacements", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const host = Context.get(yield* Layer.build(hostEnvironmentLayer), Environment.Service)
        const other = elsewhere(tmp.path, host)
        yield* Effect.gen(function* () {
          const registry = yield* Tool.Service
          const formatter = yield* Formatter.Service
          yield* formatter.transform((editor) => {
            editor.set({
              name: "source",
              project: { tmp: tmp.path, workspace: tmp.path },
              extensions: [".case"],
              enabled: Effect.succeed(["/bin/sh", "-c", 'printf unexpected > "$1"', "test", "$FILE"]),
            })
            editor.set({
              name: "destination",
              extensions: [".CASE"],
              enabled: Effect.succeed([
                process.execPath,
                "-e",
                "require('fs').appendFileSync(process.argv.at(-1), 'trusted')",
                "$FILE",
              ]),
            })
            editor.set({
              name: "remove",
              extensions: [".remove"],
              enabled: Effect.succeed([
                process.execPath,
                "-e",
                "require('fs').unlinkSync(process.argv.at(-1))",
                "$FILE",
              ]),
            })
          })
          yield* Effect.promise(() => fs.writeFile(path.join(tmp.path, "doc.case"), "one\n"))
          expect(
            yield* execute(registry, "patch", {
              patchText:
                "*** Begin Patch\n*** Update File: doc.case\n*** Move to: doc.CASE\n@@\n-one\n+two\n*** End Patch",
            }),
          ).toMatchObject({ status: "completed" })
          expect(yield* Effect.promise(() => fs.readFile(path.join(tmp.path, "doc.CASE"), "utf8"))).toBe("two\ntrusted")
          expect(
            yield* execute(registry, "patch", {
              patchText: "*** Begin Patch\n*** Add File: bad.remove\n+one\n*** End Patch",
            }),
          ).toMatchObject({
            status: "error",
            error: { message: expect.stringContaining("Failed to format bad.remove") },
          })
        }).pipe(
          Effect.provide(
            AppNodeBuilder.build(LayerNode.group([Tool.node, Formatter.node, fileToolsNode]), [
              ...other.replacements,
              Config.node.replace(Config.testLayer()),
            ]),
          ),
        )
      }),
    ),
  )

  it.live("does not run for a file in another environment, nor on this machine's file at the same path", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const file = path.join(tmp.path, "notes.md")
        yield* Effect.promise(() => fs.writeFile(file, "session\n"))
        const other = elsewhere(tmp.path)

        expect(yield* run(other)).toEqual([])
        expect(new TextDecoder().decode((yield* other.environment.files.read(file)).bytes)).toBe("two\n")
        expect(yield* Effect.promise(() => fs.readFile(file, "utf8"))).toBe("session\n")
      }),
    ),
  )

  const symlinkTest = process.platform === "win32" ? it.live.skip : it.live
  symlinkTest(
    "matches the requested extension but passes the literal approved target to trusted Write and Patch formatters",
    () =>
      withTempDir((tmp) =>
        Effect.gen(function* () {
          const file = path.join(tmp.path, "body$&.txt")
          const alias = path.join(tmp.path, "notes.md")
          yield* Effect.promise(async () => {
            await fs.writeFile(file, "before")
            await fs.symlink(file, alias)
          })
          const host = Context.get(yield* Layer.build(hostEnvironmentLayer), Environment.Service)
          expect(yield* run(elsewhere(tmp.path, host), "replace")).toMatchObject([
            { args: expect.arrayContaining([file]) },
            { args: expect.arrayContaining([file]) },
          ])
          expect(yield* Effect.promise(() => fs.readlink(alias))).toBe(file)
          expect(yield* Effect.promise(() => fs.readFile(file, "utf8"))).toBe("two\nformatted\nformatted\n")
        }),
      ),
  )

  symlinkTest("Write and Patch continue with the next trusted formatter after an unsuccessful atomic save", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const file = path.join(tmp.path, "body.data")
        const alias = path.join(tmp.path, "notes.md")
        yield* Effect.promise(async () => {
          await fs.writeFile(file, "before")
          await fs.symlink(file, alias)
        })
        const host = Context.get(yield* Layer.build(hostEnvironmentLayer), Environment.Service)
        expect(yield* run(elsewhere(tmp.path, host), "fallback")).toHaveLength(4)
        expect(yield* Effect.promise(() => fs.readlink(alias))).toBe(file)
        expect(yield* Effect.promise(() => fs.readFile(file, "utf8"))).toBe("two\nfirst\nformatted\nfirst\nformatted\n")
      }),
    ),
  )

  it.live("reads back the replacement from a trusted formatter that saves atomically", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const file = path.join(tmp.path, "notes.md")
        const host = Context.get(yield* Layer.build(hostEnvironmentLayer), Environment.Service)
        expect(yield* run(elsewhere(tmp.path, host), "replace")).toHaveLength(2)
        expect(yield* Effect.promise(() => fs.readFile(file, "utf8"))).toBe("two\nformatted\nformatted\n")
      }),
    ),
  )

  it.live("runs for a file whose environment has this machine's id", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const file = path.join(tmp.path, "notes.md")
        const host = Context.get(yield* Layer.build(hostEnvironmentLayer), Environment.Service)

        expect(yield* run(elsewhere(tmp.path, host))).toMatchObject([
          { args: expect.arrayContaining([file]) },
          { args: expect.arrayContaining([file]) },
        ])
        expect(yield* Effect.promise(() => fs.readFile(file, "utf8"))).toBe("two\nformatted\nformatted\n")
      }),
    ),
  )
})
