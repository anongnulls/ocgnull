import fs from "fs/promises"
import path from "path"
import { describe, expect } from "bun:test"
import { Effect, Exit, Layer, Tracer } from "effect"
import { FileMutation } from "@opencode/core/file-mutation"
import { FileWrite } from "@opencode/core/file-write"
import { Config } from "@opencode/core/config"
import { Flag } from "@opencode/core/flag"
import { formatProject } from "@opencode/core/formatter/project"
import { Formatter } from "@opencode/core/formatter"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Environment } from "@opencode/core/environment/index"
import { Location } from "@opencode/core/location"
import { FileAccess } from "@opencode/core/file-access"
import { Permission } from "@opencode/core/permission"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { Tool } from "@opencode/core/tool"
import { WriteTool } from "@opencode/core/tool/plugin/write"
import { transformEnvironmentFiles } from "./fixture/environment"
import { location } from "./fixture/location"
import { tmpdir, withTempDir } from "./fixture/tmpdir"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { testEffect } from "./lib/effect"
import { permissionLayer } from "./lib/permission"
import { toolIdentity, executeTool, registerToolPlugin, toolDefinitions } from "./lib/tool"

const writeToolNode = makeLocationNode({
  name: "test/write-tool-plugin",
  layer: Layer.effectDiscard(registerToolPlugin(WriteTool.Plugin)),
  deps: [Tool.node, FileWrite.node, Config.node, Flag.node],
})

const sessionID = Session.ID.make("ses_write_tool_test")
const makeWriteFixture = () => {
  const fixture: {
    assertions: Permission.AssertInput[]
    reads: Array<{ target: string; length?: number }>
    writes: string[]
    denyAction?: string
    denyResource?: string
    prepare: Formatter.Interface["prepare"]
    formatFile: (target: string) => Effect.Effect<boolean, Environment.Failed>
  } = {
    assertions: [],
    reads: [],
    writes: [],
    prepare: () => Effect.succeed(undefined),
    formatFile: () => Effect.succeed(false),
  }

  const permission = permissionLayer({
    assert: (input) =>
      Effect.sync(() => fixture.assertions.push(input)).pipe(
        Effect.andThen(
          input.action === fixture.denyAction ||
            (fixture.denyResource && input.resources.includes(fixture.denyResource))
            ? Effect.fail(
                new Permission.BlockedError({
                  rules: [],
                  permission: input.action,
                  resources: input.resources,
                }),
              )
            : Effect.void,
        ),
      ),
  })

  const formatter = Layer.mock(Formatter.Service, {
    prepare: (target, content) => fixture.prepare(target, content),
    file: (target) => fixture.formatFile(target.absolute),
  })

  return Object.assign(fixture, { permission, formatter })
}

const withTool = <A, E, R>(
  directory: string,
  fixture: ReturnType<typeof makeWriteFixture>,
  body: (registry: Tool.Interface) => Effect.Effect<A, E, R>,
) => {
  const activeLocation = Layer.succeed(
    Location.Service,
    Location.Service.of(location({ directory: AbsolutePath.make(directory) })),
  )
  return Effect.gen(function* () {
    const registry = yield* Tool.Service
    return yield* body(registry)
  }).pipe(
    Effect.provide(
      AppNodeBuilder.build(LayerNode.group([Tool.node, FileAccess.node, FileMutation.node, writeToolNode]), [
        Environment.node.replace(
          transformEnvironmentFiles((files) => ({
            read: (target, options) =>
              Effect.sync(() => fixture.reads.push({ target, length: options?.length })).pipe(
                Effect.andThen(files.read(target, options)),
              ),
            write: (target, content) =>
              Effect.sync(() => fixture.writes.push(target)).pipe(Effect.andThen(files.write(target, content))),
          })),
        ),
        Location.node.replace(activeLocation),
        Formatter.node.replace(fixture.formatter),
        Permission.node.replace(fixture.permission),
        Config.node.replace(Config.testLayer()),
      ]),
    ),
  )
}

const call = (input: typeof WriteTool.Input.Type, id = "call-write") => ({
  sessionID,
  ...toolIdentity,
  call: { type: "tool-call" as const, id, name: "write", input },
})

const it = testEffect(Layer.succeed(Flag.Overrides, undefined))

describe("WriteTool", () => {
  const sandboxTest = process.platform === "linux" || process.platform === "darwin" ? it.live : it.live.skip
  sandboxTest("writes approved project output once while preserving the inode and access policy", () =>
    withTempDir((tmp) => {
      const fixture = makeWriteFixture()
      const file = path.join(tmp.path, "note.txt")
      fixture.formatFile = () => Effect.die("unexpected post-save formatting")
      fixture.prepare = (target, content) =>
        formatProject(
          {
            run: (cmd) =>
              Effect.promise(async () => {
                if (cmd._tag !== "StandardCommand" || !cmd.options.cwd) throw new Error("expected a staged command")
                expect(fixture.assertions.map((input) => input.action)).toEqual(["edit"])
                expect(fixture.writes).toEqual([])
                const staged = path.join(cmd.options.cwd, "input.txt")
                expect(await fs.readFile(file, "utf8")).toBe("\uFEFFbefore")
                expect(await fs.readFile(staged, "utf8")).toBe("draft")
                await fs.writeFile(staged, "formatted")
                return {
                  command: "",
                  exitCode: 0,
                  stdout: Buffer.alloc(0),
                  stderr: Buffer.alloc(0),
                  stdoutTruncated: false,
                  stderrTruncated: false,
                }
              }),
          },
          target,
          tmp.path,
          ["fixture", "$FILE"],
          content,
        )
      return withTool(tmp.path, fixture, (registry) =>
        Effect.gen(function* () {
          yield* Effect.promise(() => fs.writeFile(file, "\uFEFFbefore", { mode: 0o600 }))
          const acl = process.platform === "linux" && Bun.which("setfacl") && Bun.which("getfacl")
          const readAcl = () => Bun.spawnSync(["getfacl", "-cpn", file]).stdout.toString()
          const applied = acl && Bun.spawnSync(["setfacl", "-m", "u:65534:r--,g::---,m::r--", file]).success
          const policy = applied ? readAcl() : undefined
          const original = yield* Effect.promise(() => fs.stat(file))
          const result = yield* executeTool(registry, call({ path: "note.txt", content: "draft" }))
          expect(result.status).toBe("completed")
          expect(fixture.writes).toEqual([file])
          expect(yield* Effect.promise(() => fs.readFile(file, "utf8"))).toBe("\uFEFFformatted")
          expect((yield* Effect.promise(() => fs.stat(file))).ino).toBe(original.ino)
          if (policy !== undefined) {
            expect(policy).toContain("group::---")
            expect(readAcl()).toBe(policy)
          }
        }),
      )
    }),
  )

  it.live("acknowledges the save if the formatter cannot commit its output", () =>
    withTempDir((tmp) => {
      const fixture = makeWriteFixture()
      fixture.formatFile = (file) =>
        Effect.fail(new Environment.Failed({ path: file, cause: new Error("replacement failed") }))
      return withTool(tmp.path, fixture, (registry) =>
        Effect.gen(function* () {
          const result = yield* executeTool(registry, call({ path: "note.txt", content: "saved text" }))
          expect(result).toMatchObject({
            status: "error",
            error: {
              type: "tool.execution",
              message: "Saved note.txt, but formatting failed. Read the current file before retrying.",
            },
          })
          expect(fixture.writes).toHaveLength(1)
          expect(yield* Effect.promise(() => fs.readFile(path.join(tmp.path, "note.txt"), "utf8"))).toBe("saved text")
        }),
      )
    }),
  )

  it.live("registers and creates a relative file through FileMutation once", () =>
    withTempDir((tmp) => {
      const fixture = makeWriteFixture()
      return withTool(tmp.path, fixture, (registry) =>
        Effect.gen(function* () {
          expect(yield* toolDefinitions(registry)).toMatchObject([
            { name: "write", outputSchema: { type: "string" } },
            { name: "execute" },
          ])
          const settled = yield* executeTool(registry, call({ path: "src/new.txt", content: "created" }))
          expect(settled).toEqual({
            status: "completed",
            output: "Created file successfully: src/new.txt",
            content: [{ type: "text", text: "Created file successfully: src/new.txt" }],
          })
          expect(yield* Effect.promise(() => fs.readFile(path.join(tmp.path, "src", "new.txt"), "utf8"))).toBe(
            "created",
          )
          expect(fixture.assertions).toMatchObject([
            { sessionID, action: "edit", resources: ["src/new.txt"], save: ["*"] },
          ])
          expect(fixture.assertions[0]?.metadata).toMatchObject({
            files: [
              {
                file: "src/new.txt",
                status: "added",
                additions: 1,
                deletions: 0,
                patch: expect.stringContaining("+created"),
              },
            ],
          })
          expect(fixture.writes).toEqual([
            path.join(yield* Effect.promise(() => fs.realpath(tmp.path)), "src", "new.txt"),
          ])
        }),
      )
    }),
  )

  it.live("formats the committed file", () =>
    withTempDir((tmp) => {
      const fixture = makeWriteFixture()
      const target = path.join(tmp.path, "formatted.txt")
      fixture.formatFile = (file) =>
        Effect.promise(async () => {
          await fs.writeFile(file, (await fs.readFile(file, "utf8")).toUpperCase())
          return true
        })
      return withTool(tmp.path, fixture, (registry) =>
        Effect.gen(function* () {
          expect(yield* executeTool(registry, call({ path: "formatted.txt", content: "format me" }))).toMatchObject({
            status: "completed",
          })
          expect(yield* Effect.promise(() => fs.readFile(target, "utf8"))).toBe("FORMAT ME")
        }),
      )
    }),
  )

  it.live("overwrites a relative existing file and reports that it wrote the file", () =>
    withTempDir((tmp) => {
      const fixture = makeWriteFixture()
      return Effect.promise(() => fs.writeFile(path.join(tmp.path, "existing.txt"), "before")).pipe(
        Effect.andThen(
          withTool(tmp.path, fixture, (registry) =>
            executeTool(registry, call({ path: "existing.txt", content: "after" })),
          ),
        ),
        Effect.andThen((settled) =>
          Effect.gen(function* () {
            expect(settled).toEqual({
              status: "completed",
              output: "Wrote file successfully: existing.txt",
              content: [{ type: "text", text: "Wrote file successfully: existing.txt" }],
            })
            expect(fixture.assertions[0]?.metadata).toMatchObject({
              files: [
                {
                  file: "existing.txt",
                  status: "modified",
                  additions: 1,
                  deletions: 1,
                  patch: expect.stringMatching(/-before[\s\S]*\+after/),
                },
              ],
            })
            expect(yield* Effect.promise(() => fs.readFile(path.join(tmp.path, "existing.txt"), "utf8"))).toBe("after")
            expect(fixture.writes).toHaveLength(1)
          }),
        ),
      )
    }),
  )

  it.live("preserves exactly one BOM when overwriting existing files", () =>
    withTempDir((tmp) => {
      const fixture = makeWriteFixture()
      const preserved = path.join(tmp.path, "preserved.txt")
      const deduplicated = path.join(tmp.path, "deduplicated.txt")
      fixture.formatFile = (target) =>
        Effect.promise(async () => {
          await fs.writeFile(target, `\uFEFF\uFEFF\uFEFF${(await fs.readFile(target, "utf8")).replace(/^\uFEFF+/, "")}`)
          return true
        })
      return Effect.promise(() =>
        Promise.all([fs.writeFile(preserved, "\uFEFFbefore"), fs.writeFile(deduplicated, "\uFEFFbefore")]),
      ).pipe(
        Effect.andThen(
          withTool(tmp.path, fixture, (registry) =>
            Effect.gen(function* () {
              yield* executeTool(registry, call({ path: "preserved.txt", content: "after" }, "call-preserved"))
              yield* executeTool(
                registry,
                call({ path: "deduplicated.txt", content: "\uFEFFafter" }, "call-deduplicated"),
              )

              expect(yield* Effect.promise(() => fs.readFile(preserved, "utf8"))).toBe("\uFEFFafter")
              expect(yield* Effect.promise(() => fs.readFile(deduplicated, "utf8"))).toBe("\uFEFFafter")
            }),
          ),
        ),
      )
    }),
  )

  it.live("accepts an absolute file path inside the active Location", () =>
    withTempDir((tmp) => {
      const fixture = makeWriteFixture()
      const target = path.join(tmp.path, "absolute.txt")
      return withTool(tmp.path, fixture, (registry) =>
        executeTool(registry, call({ path: target, content: "inside" })),
      ).pipe(
        Effect.andThen((result) =>
          Effect.gen(function* () {
            expect(result).toMatchObject({
              status: "completed",
              content: [{ type: "text", text: "Created file successfully: absolute.txt" }],
            })
            expect(fixture.assertions.map((input) => input.action)).toEqual(["edit"])
            expect(yield* Effect.promise(() => fs.readFile(target, "utf8"))).toBe("inside")
          }),
        ),
      )
    }),
  )

  it.live("writes an external symlink target after both permissions", () =>
    Effect.acquireUseRelease(
      Effect.promise(() => Promise.all([tmpdir(), tmpdir()])),
      ([active, outside]) => {
        const fixture = makeWriteFixture()
        if (process.platform === "win32") return Effect.void
        const target = path.join(outside.path, "external.txt")
        const link = path.join(active.path, "link.txt")
        return Effect.promise(async () => {
          await fs.writeFile(target, "before")
          await fs.symlink(target, link)
        }).pipe(
          Effect.andThen(
            withTool(active.path, fixture, (registry) =>
              executeTool(registry, call({ path: "link.txt", content: "after" })),
            ),
          ),
          Effect.andThen((result) =>
            Effect.sync(() => {
              expect(result.status).toBe("completed")
              expect(fixture.assertions.map((input) => input.action)).toEqual(["external_directory", "edit"])
              expect(fixture.assertions[0]?.resources).toEqual([path.join(outside.path, "*")])
              expect(fixture.assertions[1]?.resources).toEqual(["link.txt", target])
            }),
          ),
          Effect.andThen(Effect.promise(() => fs.readFile(target, "utf8"))),
          Effect.tap((content) => Effect.sync(() => expect(content).toBe("after"))),
        )
      },
      ([active, outside]) =>
        Effect.promise(() =>
          Promise.all([active[Symbol.asyncDispose](), outside[Symbol.asyncDispose]()]).then(() => undefined),
        ),
    ),
  )

  it.live("leaves a protected file unchanged when write permission covers only its alias", () =>
    withTempDir(({ path: directory }) =>
      Effect.gen(function* () {
        if (process.platform === "win32") return
        const fixture = makeWriteFixture()
        fixture.denyResource = "protected.txt"
        const protectedFile = path.join(directory, "protected.txt")
        yield* Effect.promise(async () => {
          await fs.writeFile(protectedFile, "fixture")
          await fs.symlink("protected.txt", path.join(directory, "alias.txt"))
        })
        const result = yield* withTool(directory, fixture, (registry) =>
          executeTool(registry, call({ path: "alias.txt", content: "blocked" })),
        )
        expect(result.status).toBe("error")
        expect(fixture.assertions).toMatchObject([{ action: "edit", resources: ["alias.txt", "protected.txt"] }])
        expect(fixture.writes).toEqual([])
        expect(yield* Effect.promise(() => fs.readFile(protectedFile, "utf8"))).toBe("fixture")
      }),
    ),
  )

  it.live("approves an explicit external absolute path before edit", () =>
    Effect.acquireUseRelease(
      Effect.promise(() => Promise.all([tmpdir(), tmpdir()])),
      ([active, outside]) => {
        const fixture = makeWriteFixture()
        const target = path.join(outside.path, "external.txt")
        return withTool(active.path, fixture, (registry) =>
          executeTool(registry, call({ path: target, content: "external" })),
        ).pipe(
          Effect.andThen((settled) =>
            Effect.gen(function* () {
              const absoluteTarget = target
              expect(fixture.assertions.map((input) => input.action)).toEqual(["external_directory", "edit"])
              expect(fixture.assertions[0]).toMatchObject({
                resources: [path.join(outside.path, "*").replaceAll("\\", "/")],
              })
              expect(fixture.assertions[1]).toMatchObject({
                resources: [absoluteTarget.replaceAll("\\", "/")],
                save: ["*"],
              })
              expect(settled).toMatchObject({
                status: "completed",
                output: `Created file successfully: ${absoluteTarget.replaceAll("\\", "/")}`,
              })
              expect(yield* Effect.promise(() => fs.readFile(target, "utf8"))).toBe("external")
              expect(fixture.writes).toEqual([absoluteTarget])
            }),
          ),
        )
      },
      ([active, outside]) =>
        Effect.promise(() =>
          Promise.all([active[Symbol.asyncDispose](), outside[Symbol.asyncDispose]()]).then(() => undefined),
        ),
    ),
  )

  it.live("saves external directory approval at the nearest project directory", () =>
    Effect.acquireUseRelease(
      Effect.promise(() => Promise.all([tmpdir(), tmpdir()])),
      ([active, outside]) => {
        const fixture = makeWriteFixture()
        const repo = path.join(outside.path, "repo")
        const nested = path.join(repo, "packages", "app")
        const target = path.join(nested, "external.txt")
        return Effect.promise(() =>
          Promise.all([fs.mkdir(path.join(repo, ".git"), { recursive: true }), fs.mkdir(nested, { recursive: true })]),
        ).pipe(
          Effect.andThen(
            withTool(active.path, fixture, (registry) =>
              executeTool(registry, call({ path: target, content: "external" })),
            ),
          ),
          Effect.andThen(
            Effect.gen(function* () {
              expect(fixture.assertions[0]).toMatchObject({
                action: "external_directory",
                resources: [path.join(nested, "*").replaceAll("\\", "/")],
                save: [path.join(repo, "*").replaceAll("\\", "/")],
              })
            }),
          ),
        )
      },
      ([active, outside]) =>
        Effect.promise(() =>
          Promise.all([active[Symbol.asyncDispose](), outside[Symbol.asyncDispose]()]).then(() => undefined),
        ),
    ),
  )

  it.live("does not write when external_directory or edit approval is denied", () =>
    Effect.acquireUseRelease(
      Effect.promise(() => Promise.all([tmpdir(), tmpdir()])),
      ([active, outside]) =>
        Effect.gen(function* () {
          const external = path.join(outside.path, "denied.txt")
          const fixture = makeWriteFixture()
          fixture.denyAction = "external_directory"
          expect(
            yield* withTool(active.path, fixture, (registry) =>
              executeTool(registry, call({ path: external, content: "blocked" })),
            ),
          ).toEqual({
            status: "error",
            error: { type: "permission.rejected", message: "Permission denied: external_directory" },
          })
          expect(fixture.assertions.map((input) => input.action)).toEqual(["external_directory"])
          expect(fixture.writes).toEqual([])

          const deniedEdit = makeWriteFixture()
          deniedEdit.denyAction = "edit"
          expect(
            yield* withTool(active.path, deniedEdit, (registry) =>
              executeTool(registry, call({ path: "denied.txt", content: "blocked" })),
            ),
          ).toEqual({
            status: "error",
            error: { type: "permission.rejected", message: "Permission denied: edit" },
          })
          expect(deniedEdit.assertions.map((input) => input.action)).toEqual(["edit"])
          expect(deniedEdit.writes).toEqual([])
        }),
      ([active, outside]) =>
        Effect.promise(() =>
          Promise.all([active[Symbol.asyncDispose](), outside[Symbol.asyncDispose]()]).then(() => undefined),
        ),
    ),
  )

  it.live("creates a new unformatted file without span failures or post-write reads", () => {
    const spans: Tracer.NativeSpan[] = []
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options)
        spans.push(span)
        return span
      },
    })
    return withTempDir((tmp) => {
      const fixture = makeWriteFixture()
      return withTool(tmp.path, fixture, (registry) =>
        Effect.gen(function* () {
          const target = path.join(yield* Effect.promise(() => fs.realpath(tmp.path)), "src", "fresh.txt")
          const settled = yield* executeTool(registry, call({ path: "src/fresh.txt", content: "hello" }))
          expect(settled.status).toBe("completed")
          // Only the pre-write diff probe and the 3-byte BOM header check run; the written file is not re-read.
          expect(fixture.reads).toEqual([
            { target, length: undefined },
            { target, length: 3 },
          ])
          const mutationSpans = spans.filter((span) => span.name.startsWith("FileMutation."))
          expect(mutationSpans.some((span) => span.name === "FileMutation.readOptionalText")).toBe(true)
          for (const span of mutationSpans) {
            if (span.status._tag === "Ended") {
              expect(Exit.isFailure(span.status.exit)).toBe(false)
            }
          }
        }),
      ).pipe(Effect.provideService(Tracer.Tracer, tracer))
    })
  })
})
