import path from "node:path"
import fs from "node:fs/promises"
import { expect } from "bun:test"
import { Effect, Layer, Stream } from "effect"
import type { ChildProcess } from "effect/process"
import { Config } from "@opencode/core/config"
import { ConfigAgentPlugin } from "@opencode/core/config/plugin/agent"
import { Agent } from "@opencode/core/agent"
import { Directory } from "@opencode/schema/config"
import { Bus } from "@opencode/core/bus"
import { ConfigFormatterPlugin } from "@opencode/core/config/plugin/formatter"
import { ConfigMcpPlugin } from "@opencode/core/config/plugin/mcp"
import { Credential } from "@opencode/core/credential"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { bindLocalPath } from "@opencode/core/environment/local"
import { Environment } from "@opencode/core/environment/index"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { Formatter } from "@opencode/core/formatter"
import { formatProject } from "@opencode/core/formatter/project"
import { Location } from "@opencode/core/location"
import { Mcp } from "@opencode/core/mcp/index"
import { AbsolutePath } from "@opencode/core/schema"
import { WellKnown } from "@opencode/core/wellknown"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { Npm } from "@opencode/util/npm"
import { AppProcess } from "@opencode/util/process"
import { emptyCredentialNode, emptyWellknownNode } from "../fixture/config-nodes"
import { hostEnvironmentLayer } from "../fixture/environment"
import { location } from "../fixture/location"
import { withTempDir } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"
import { agentHost, host } from "../plugin/host"

const it = testEffect(Layer.empty)
const sandboxSupported = process.platform === "linux" || process.platform === "darwin"
const sandboxTest = sandboxSupported ? it.live : it.live.skip

it.live("starts only approved project definitions and keeps trusted server names reserved", () =>
  withTempDir((tmp) =>
    Effect.gen(function* () {
      const workspace = path.join(tmp.path, "repo")
      const config = path.join(tmp.path, "profile")
      const source = "ocgnull.json"
      const linked = path.join(tmp.path, "link")
      const formatter = { command: ["fixture", "$FILE"], extensions: [".fixture"] }
      const disabled = { ...formatter, disabled: true }
      const server = { type: "local", command: ["worker"] }
      const trusted = { type: "local", command: ["trusted"] }
      const approved = [
        { workspace, source, kind: "formatter", name: "fixture", definition: formatter },
        { workspace, source, kind: "mcp", name: "shared", definition: server },
        { workspace, source, kind: "mcp", name: "project", definition: server },
      ]
      yield* Effect.promise(async () => {
        await fs.mkdir(workspace)
        await fs.symlink(workspace, linked, "junction")
        await fs.mkdir(config)
        await fs.mkdir(path.join(workspace, ".ocgnull"))
        await fs.writeFile(path.join(config, source), JSON.stringify({ mcp: { servers: { shared: trusted } } }))
      })

      const check = (
        permissions: unknown,
        { changed = false, nested = false, directory = workspace, name = "fixture", override = false } = {},
      ) =>
        Effect.gen(function* () {
          const file = path.join(directory, "note.fixture")
          const starts: ChildProcess.Command[] = []
          const servers = new Map<string, unknown>()
          const stamp = changed ? { environment: { MODE: "other" } } : {}
          const definition = { ...server, ...stamp }
          yield* Effect.promise(async () => {
            await fs.writeFile(path.join(config, "project-approvals.json"), JSON.stringify(permissions))
            const data = JSON.stringify({
              formatter: { [name]: { ...formatter, ...(changed && { command: ["other", "$FILE"] }) } },
              mcp: { servers: { shared: server, project: definition } },
            })
            await fs.writeFile(path.join(workspace, source), nested ? "{}" : data)
            const supplementary = override ? JSON.stringify({ formatter: { [name]: disabled } }) : "{}"
            await fs.writeFile(path.join(workspace, ".ocgnull", source), nested ? data : supplementary)
            await fs.writeFile(file, "text")
          })
          const graph = AppNodeBuilder.build(
            LayerNode.group([
              Config.node,
              Formatter.node,
              Npm.node,
              AppProcess.node,
              Location.node,
              Global.node,
              FSUtil.node,
            ]),
            [
              Config.node.replace(Config.configured({ system: false })),
              Location.node.replace(
                Layer.succeed(Location.Service, location({ directory: AbsolutePath.make(directory) })),
              ),
              Global.node.replace(Global.layerWith({ config, tmp: path.join(tmp.path, "tmp") })),
              Credential.node.replace(emptyCredentialNode),
              WellKnown.node.replace(emptyWellknownNode),
              Watcher.node.replace(Watcher.testLayer),
              AppProcess.node.replace(
                Layer.mock(AppProcess.Service, {
                  run: (cmd) =>
                    Effect.sync(() => {
                      starts.push(cmd)
                      return {
                        command: "",
                        exitCode: 0,
                        stdout: Buffer.alloc(0),
                        stderr: Buffer.alloc(0),
                        stdoutTruncated: false,
                        stderrTruncated: false,
                      }
                    }),
                }),
              ),
            ],
          )
          const formatted = yield* Effect.gen(function* () {
            yield* ConfigFormatterPlugin.Plugin.effect(host())
            yield* ConfigMcpPlugin.register(Stream.empty)
            const environment = yield* Environment.Service
            const service = yield* Formatter.Service
            const format = Effect.fnUntraced(function* (value: string) {
              const { files } = yield* bindLocalPath(environment.files, value)
              const target = {
                absolute: AbsolutePath.make(value),
                resource: "note.fixture",
                environment: { ...environment, files },
              }
              expect(yield* service.file(target)).toBe(false)
              return (yield* service.prepare(target, "draft")) !== undefined
            })
            const outside = path.join(tmp.path, "outside.fixture")
            yield* Effect.promise(() => fs.writeFile(outside, "private marker"))
            if (sandboxSupported) {
              const alias = path.join(directory, "alias.fixture")
              yield* Effect.promise(async () => {
                await fs.rm(alias, { force: true })
                await fs.symlink(outside, alias)
              })
              expect(yield* format(alias)).toBe(false)
            }
            expect(yield* format(outside)).toBe(false)
            return yield* format(file)
          }).pipe(
            Effect.scoped,
            Effect.provide(graph),
            Effect.provide(hostEnvironmentLayer),
            Effect.provide(
              Layer.mock(Mcp.Service, {
                transform: (edit) =>
                  Effect.sync(() => {
                    edit({
                      get: () => undefined,
                      set: (name, server) => servers.set(name, server),
                      list: () => [],
                      remove: () => {},
                      update: () => {},
                    })
                    return { dispose: Effect.void }
                  }),
                reload: () => Effect.void,
              }),
            ),
          )
          expect(servers.get("shared")).toMatchObject(trusted)
          return { starts, formatted, project: servers.get("project") }
        })

      const skipped = { starts: [], formatted: false, project: undefined }
      expect(yield* check([])).toEqual(skipped)
      const result = yield* check(approved)
      expect(result.project).toMatchObject(server)
      expect(result.formatted).toBe(sandboxSupported)
      expect(result.starts).toHaveLength(sandboxSupported ? 1 : 0)
      if (sandboxSupported) {
        const launch = result.starts[0]
        if (launch._tag !== "StandardCommand") throw new Error("expected a direct process")
        expect(launch.options.extendEnv).toBe(false)
        expect(Object.keys(launch.options.env ?? {}).sort()).toEqual(["HOME", "PATH", "TMPDIR"])
      }
      expect(yield* check(approved, { changed: true })).toEqual(skipped)
      expect(yield* check(approved, { nested: true })).toEqual(skipped)
      expect(yield* check(approved.map((item) => ({ ...item, workspace: tmp.path })))).toEqual(skipped)
      const override = { ...approved[0], source: path.join(".ocgnull", source), definition: disabled }
      const overridden = yield* check([...approved, override], { override: true })
      expect(overridden.starts).toHaveLength(0)
      expect(overridden.formatted).toBe(false)
      expect(overridden.project).toMatchObject(server)
      const unapproved = yield* check(approved, { override: true })
      expect(unapproved.formatted).toBe(result.formatted)
      const settings = (formatter: unknown) =>
        Effect.promise(() =>
          fs.writeFile(path.join(config, source), JSON.stringify({ formatter, mcp: { servers: { shared: trusted } } })),
        )
      const prettier = [{ ...approved[0], name: "prettier" }]
      yield* settings(true)
      const builtin = yield* check(prettier, { name: "prettier" })
      expect(builtin.starts).toHaveLength(sandboxSupported ? 1 : 0)
      expect(builtin.formatted).toBe(sandboxSupported)
      yield* settings({ prettier: { disabled: true, extensions: [".fixture"] } })
      expect(yield* check(prettier, { name: "prettier" })).toEqual(skipped)
      // Disabling a trusted name still permits a separately approved project name.
      expect((yield* check(approved)).formatted).toBe(sandboxSupported)
      yield* settings(undefined)
      const fromLink = yield* check(approved, { directory: linked })
      expect(fromLink.project).toMatchObject(server)
      expect(fromLink.formatted).toBe(sandboxSupported)
      expect(
        yield* check(
          approved.map((item) => ({ ...item, workspace: linked })),
          { directory: linked },
        ),
      ).toEqual(skipped)
    }),
  ),
)

for (const mode of ["unchanged", "changed", "replaced", "failed", "late", "success", "noop", "bom"] as const) {
  sandboxTest(`prepares formatter output without publishing over the original snapshot (${mode})`, () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const environment = yield* Environment.Service
        const absolute = AbsolutePath.make(path.join(tmp.path, "sample.txt"))
        const real = path.join(tmp.path, "real.txt")
        yield* Effect.promise(async () => {
          await fs.writeFile(real, mode === "bom" ? "\uFEFFone" : "one")
          await fs.symlink(real, absolute)
        })
        const original = yield* Effect.promise(() => fs.stat(real))
        const { files } = yield* bindLocalPath(environment.files, absolute)
        const target = { absolute, resource: "sample.txt", environment: { ...environment, files } }
        const run: AppProcess.Interface["run"] = (cmd) =>
          Effect.promise(async () => {
            if (cmd._tag !== "StandardCommand" || !cmd.options.cwd) throw new Error("expected a staged command")
            if (mode === "replaced") await fs.rename(real, real + ".old")
            if (["replaced", "changed", "unchanged", "failed"].includes(mode)) await fs.writeFile(real, "two")
            if (mode !== "unchanged" && mode !== "noop")
              await fs.writeFile(path.join(cmd.options.cwd, "input.txt"), "formatted")
            return {
              command: "",
              exitCode: mode === "failed" ? 1 : 0,
              stdout: Buffer.alloc(0),
              stderr: Buffer.alloc(0),
              stdoutTruncated: false,
              stderrTruncated: false,
            }
          })
        const proposal = mode === "bom" ? "\uFEFFdraft" : "draft"
        const result = yield* formatProject({ run }, target, tmp.path, ["fixture", "$FILE"], proposal).pipe(
          Effect.result,
        )
        expect(yield* Effect.promise(() => fs.readlink(absolute))).toBe(real)
        if (mode === "success" || mode === "noop" || mode === "bom") {
          const expected = { success: "formatted", noop: "draft", bom: "\uFEFFformatted" }
          expect((yield* Effect.promise(() => fs.stat(real))).ino).toBe(original.ino)
          expect(Buffer.from((yield* files.read(absolute)).bytes).toString()).toBe(mode === "bom" ? "\uFEFFone" : "one")
          expect(result).toMatchObject({ _tag: "Success", success: expected[mode] })
        } else if (mode === "late") {
          expect(result).toMatchObject({ _tag: "Success", success: "formatted" })
          // A concurrent save after the command exits still owns the file.
          // Reading a BOM must not reset the expected version.
          yield* Effect.promise(() => fs.writeFile(real, "external save"))
          yield* files.read(absolute, { offset: 0, length: 3 })
          const write = yield* files.write(absolute, Buffer.from("formatted")).pipe(Effect.result)
          expect(write._tag).toBe("Failure")
          expect(yield* Effect.promise(() => fs.readFile(real, "utf8"))).toBe("external save")
        } else {
          expect(result._tag).toBe("Failure")
          expect(yield* Effect.promise(() => fs.readFile(real, "utf8"))).toBe("two")
        }
        const names = yield* Effect.promise(() => fs.readdir(tmp.path))
        expect(names).toHaveLength(mode === "replaced" ? 3 : 2)
      }).pipe(Effect.provide(hostEnvironmentLayer)),
    ),
  )
}

if (process.env.OCGNULL_REQUIRE_OS_SANDBOX === "1") {
  sandboxTest("edits only the staged copy without inheriting ambient environment", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const environment = yield* Environment.Service
        const processes = yield* AppProcess.Service
        const absolute = AbsolutePath.make(path.join(tmp.path, "sample.txt"))
        yield* Effect.promise(() => fs.writeFile(absolute, "before"))
        const { files } = yield* bindLocalPath(environment.files, absolute)
        const target = { absolute, resource: "sample.txt", environment: { ...environment, files } }
        const result = yield* formatProject(
          processes,
          target,
          tmp.path,
          [
            "/bin/sh",
            "-c",
            'test ! -r "$2" && test ! -w "$2" && test -z "$OCGNULL_REQUIRE_OS_SANDBOX" && printf after > "$1"',
            "test",
            "$FILE",
            absolute,
          ],
          "proposed",
        )
        expect(result).toBe("after")
        expect(yield* Effect.promise(() => fs.readFile(absolute, "utf8"))).toBe("before")
        expect(yield* Effect.promise(() => fs.readdir(tmp.path))).toEqual(["sample.txt"])
      }).pipe(Effect.provide(hostEnvironmentLayer), Effect.provide(LayerNode.compile(AppProcess.node))),
    ),
  )
}

it.live("reads only in-workspace project agent Markdown", () =>
  withTempDir((tmp) =>
    Effect.gen(function* () {
      const directory = AbsolutePath.make(path.join(tmp.path, "repo"))
      const agents = path.join(directory, "agents")
      yield* Effect.promise(async () => {
        await fs.mkdir(agents, { recursive: true })
        await fs.writeFile(path.join(agents, "inside.md"), "workspace marker")
        await fs.writeFile(path.join(tmp.path, "outside.md"), "private marker")
        await fs.symlink(path.join(tmp.path, "outside.md"), path.join(agents, "alias.md"))
      })
      const entry = new Directory({ type: "directory", path: directory })
      Config.markProject(entry)
      const service = yield* Agent.Service
      yield* ConfigAgentPlugin.Plugin.effect(
        host({ location: new Location.Info(location({ directory })), agent: agentHost(service) }),
      ).pipe(Effect.provide(Config.testLayer([entry])))
      expect(yield* service.get(Agent.ID.make("alias"))).toBeUndefined()
      expect(yield* service.get(Agent.ID.make("inside"))).toMatchObject({ system: "workspace marker" })
    }).pipe(Effect.provide(AppNodeBuilder.build(LayerNode.group([Agent.node, Bus.node, FSUtil.node, Global.node])))),
  ),
)
