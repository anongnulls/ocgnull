import fs from "fs/promises"
import path from "path"
import { describe, expect } from "bun:test"
import { Deferred, Effect, Fiber, Layer } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { App } from "@opencode/core/app"
import { Credential } from "@opencode/core/credential"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { WellKnown } from "@opencode/core/wellknown"
import { FSUtil } from "@opencode/util/fs-util"
import { AppProcess } from "@opencode/util/process"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { Database } from "@opencode/core/database/database"
import { LocationServiceMap } from "@opencode/core/location-services"
import { Plugin } from "@opencode/core/plugin"
import { SdkPlugins } from "@opencode/core/plugin/sdk"
import { AbsolutePath } from "@opencode/core/schema"
import { Info } from "@opencode/schema/config"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { FileAccess } from "../src/file-access"
import { FileWrite } from "../src/file-write"
import { Formatter } from "../src/formatter"
import { Location } from "../src/location"
import { tempGlobalLayer } from "./fixture/global"
import { offlineModels } from "./fixture/models"
import { withTempDir } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([Database.node, Bus.node, SdkPlugins.node, LocationServiceMap.node, Global.node]),
    [
      Global.node.replace(tempGlobalLayer),
      Config.node.replace(
        makeLocationNode({
          service: Config.Service,
          layer: Layer.unwrap(
            Effect.map(Location.Service, (location) =>
              Config.layer({ file: path.join(location.directory, "explicit.json") }),
            ),
          ),
          deps: [
            Watcher.node,
            Bus.node,
            FSUtil.node,
            Global.node,
            Location.node,
            Credential.node,
            WellKnown.node,
            AppProcess.node,
            App.node,
          ],
        }),
      ),
      offlineModels,
    ],
  ),
)
type ConfigInput = typeof Info.Encoded

function withTemp<A, E, R>(body: (directory: string) => Effect.Effect<A, E, R>) {
  return withTempDir((tmp) => body(tmp.path))
}

function withFormatter<A, E, R>(
  configured: ConfigInput["formatter"],
  body: (formatter: Formatter.Interface, directory: string) => Effect.Effect<A, E, R>,
) {
  return withTemp((directory) =>
    Effect.promise(() =>
      fs.writeFile(path.join(directory, "explicit.json"), JSON.stringify({ formatter: configured })),
    ).pipe(
      Effect.andThen(
        Effect.gen(function* () {
          const plugins = yield* Plugin.Service
          yield* plugins.awaitActivation
          return yield* body(yield* Formatter.Service, directory)
        }).pipe(
          Effect.scoped,
          Effect.provide(
            LocationServiceMap.Service.get(Location.Ref.make({ directory: AbsolutePath.make(directory) })),
          ),
        ),
      ),
    ),
  )
}

// Formats a file resolved the way a tool resolves it, in the environment of the Location under test.
function format(formatter: Formatter.Interface, file: string) {
  return Effect.gen(function* () {
    const access = yield* FileAccess.Service
    return yield* formatter.file(yield* access.resolve({ path: file }))
  })
}

function append(expression: string) {
  return [process.execPath, "-e", `require('fs').appendFileSync(process.argv.at(-1), ${expression})`, "$FILE"]
}

const markdown = { command: append("'md'"), extensions: [".md"] }
const project = { command: append("'project'"), extensions: [".project"] }

// Only trusted documents may merge formatter fields. Exercise two profile
// layers and the explicit config here. Project approvals have separate tests.
function withLayers<A, E, R>(
  layers: ConfigInput["formatter"][],
  body: (formatter: Formatter.Interface, directory: string) => Effect.Effect<A, E, R>,
) {
  return withTemp((directory) =>
    Effect.gen(function* () {
      const global = yield* Global.Service
      yield* Effect.promise(async () => {
        const files = [
          path.join(global.config, "ocgnull.json"),
          path.join(global.config, "ocgnull.jsonc"),
          path.join(directory, "explicit.json"),
        ]
        await Promise.all(layers.map((formatter, index) => fs.writeFile(files[index], JSON.stringify({ formatter }))))
      })
      return yield* Effect.gen(function* () {
        const plugins = yield* Plugin.Service
        yield* plugins.awaitActivation
        return yield* body(yield* Formatter.Service, directory)
      }).pipe(
        Effect.scoped,
        Effect.provide(LocationServiceMap.Service.get(Location.Ref.make({ directory: AbsolutePath.make(directory) }))),
      )
    }),
  )
}

const layered: { name: string; layers: ConfigInput["formatter"][]; expected: Record<string, string | false> }[] = [
  {
    name: "keeps lower formatters when a higher config adds another",
    layers: [{ markdown }, undefined, { project }],
    expected: { "test.md": "md", "test.project": "project" },
  },
  {
    name: "inherits omitted fields and replaces supplied arrays",
    layers: [
      { markdown: { command: append("'A'"), extensions: [".md", ".project"] } },
      { markdown: { command: append("'B'"), extensions: [".project"] } },
    ],
    expected: { "test.md": false, "test.project": "B" },
  },
  {
    name: "merges environment variables by key",
    layers: [
      {
        markdown: {
          ...markdown,
          command: append("process.env.FIRST + process.env.SECOND"),
          environment: { FIRST: "global", SECOND: "global" },
        },
      },
      { markdown: { environment: { SECOND: "project" } } },
    ],
    expected: { "test.md": "globalproject" },
  },
  {
    name: "keeps a lower disable through overrides that omit it",
    layers: [{ markdown: { ...markdown, disabled: true } }, { markdown: { command: append("'override'") }, project }],
    expected: { "test.md": false, "test.project": "project" },
  },
  {
    name: "re-enables a lower disabled formatter",
    layers: [{ markdown: { ...markdown, disabled: true } }, { markdown: { disabled: false } }],
    expected: { "test.md": "md" },
  },
  {
    name: "keeps lower formatters through an empty object",
    layers: [{ markdown }, {}],
    expected: { "test.md": "md" },
  },
  {
    name: "clears lower formatters before a later object when a higher config is true",
    layers: [{ markdown }, true, { project }],
    expected: { "test.md": false, "test.project": "project" },
  },
  {
    name: "enables only formatters configured after false",
    layers: [{ markdown }, false, { project }],
    expected: { "test.md": false, "test.project": "project" },
  },
]

describe("Formatter", () => {
  layered.forEach((entry) =>
    it.live(entry.name, () =>
      withLayers(entry.layers, (formatter, directory) =>
        Effect.forEach(Object.entries(entry.expected), ([name, expected]) =>
          Effect.gen(function* () {
            const file = path.join(directory, name)
            yield* Effect.promise(() => fs.writeFile(file, ""))
            const formatted = yield* format(formatter, file)
            expect(formatted && (yield* Effect.promise(() => fs.readFile(file, "utf8")))).toBe(expected)
          }),
        ),
      ),
    ),
  )
  ;[
    { file: "test.match", extension: ".match", matches: true },
    { file: "test.other", extension: ".match", matches: false },
    { file: "test.MATCH", extension: ".match", matches: false },
    { file: ".match", extension: ".match", matches: false },
    { file: ".match", extension: "", matches: true },
    { file: "README", extension: "", matches: true },
    { file: "test.part.match", extension: ".part.match", matches: false },
  ].forEach((entry) =>
    it.live(`matches ${entry.file} against ${JSON.stringify(entry.extension)}: ${entry.matches}`, () =>
      withFormatter(
        {
          matching: {
            command: [process.execPath, "-e", "process.exit(0)", "$FILE"],
            extensions: [entry.extension],
          },
        },
        (formatter, directory) =>
          Effect.gen(function* () {
            const file = path.join(directory, entry.file)
            yield* Effect.promise(() => fs.writeFile(file, ""))
            expect(yield* format(formatter, file)).toBe(entry.matches)
          }),
      ),
    ),
  )

  it.live("reports a missing output when a trusted formatter exits successfully after deleting the saved file", () =>
    withFormatter(
      {
        remove: {
          command: [process.execPath, "-e", "require('fs').unlinkSync(process.argv.at(-1))", "$FILE"],
          extensions: [".remove"],
        },
      },
      (formatter, directory) =>
        Effect.gen(function* () {
          const access = yield* FileAccess.Service
          const writer = yield* FileWrite.Service
          const saved = yield* access.resolve({ path: path.join(directory, "saved.remove") })
          const result = yield* writer.commit(saved, "saved").pipe(Effect.result)
          expect(result).toMatchObject({
            _tag: "Failure",
            failure: {
              _tag: "FileWrite.PostSaveError",
              operation: "formatting",
              cause: { _tag: "Environment.Failed" },
            },
          })
          const file = path.join(directory, "direct.remove")
          yield* Effect.promise(() => fs.writeFile(file, "direct"))
          expect(yield* format(formatter, file).pipe(Effect.result)).toMatchObject({
            _tag: "Failure",
            failure: { _tag: "Environment.Failed", path: file },
          })
        }),
    ),
  )

  const symlinkTest = process.platform === "win32" ? it.live.skip : it.live
  symlinkTest("rejects a changed alias before starting a trusted formatter", () =>
    withFormatter({ trusted: { command: append("'trusted'"), extensions: [".alias"] } }, (formatter, directory) =>
      Effect.gen(function* () {
        const access = yield* FileAccess.Service
        const original = path.join(directory, "original.alias")
        const other = path.join(directory, "other.alias")
        const alias = path.join(directory, "document.alias")
        yield* Effect.promise(async () => {
          await fs.writeFile(original, "original")
          await fs.writeFile(other, "other")
          await fs.symlink(original, alias)
        })
        const target = yield* access.resolve({ path: alias })
        yield* Effect.promise(async () => {
          await fs.unlink(alias)
          await fs.symlink(other, alias)
        })
        expect(yield* formatter.file(target).pipe(Effect.result)).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "Environment.Failed", path: alias },
        })
        expect(yield* Effect.promise(() => fs.readFile(original, "utf8"))).toBe("original")
        expect(yield* Effect.promise(() => fs.readFile(other, "utf8"))).toBe("other")
      }),
    ),
  )

  if (
    process.env.OCGNULL_REQUIRE_OS_SANDBOX === "1" &&
    (process.platform === "linux" || process.platform === "darwin")
  ) {
    it.live("matches a project formatter by the approved alias and stages its extension", () =>
      withFormatter({ referent: { command: append("'wrong'"), extensions: [".data"] } }, (formatter, directory) =>
        Effect.gen(function* () {
          const access = yield* FileAccess.Service
          const writer = yield* FileWrite.Service
          const real = path.join(directory, "body.data")
          const alias = path.join(directory, "notes.view")
          yield* formatter.transform((editor) =>
            editor.set({
              name: "sandbox",
              project: { tmp: directory, workspace: directory },
              extensions: [".view"],
              enabled: Effect.succeed([
                "/bin/sh",
                "-c",
                'test "$(basename "$1")" = input.view && printf formatted > "$1"',
                "test",
                "$FILE",
              ]),
            }),
          )
          yield* Effect.promise(async () => {
            await fs.writeFile(real, "before")
            await fs.symlink(real, alias)
          })
          const target = yield* access.resolve({ path: alias })
          expect((yield* writer.commit(target, "draft")).formatted).toBe("formatted")
          expect(yield* Effect.promise(() => fs.readlink(alias))).toBe(real)
          expect(yield* Effect.promise(() => fs.readFile(real, "utf8"))).toBe("formatted")
          // The referent's trusted rule cannot take over the post-save pass.
          expect(yield* formatter.file(target)).toBe(false)
          const other = path.join(directory, "other.data")
          yield* Effect.promise(async () => {
            await fs.writeFile(other, "unrelated")
            await fs.unlink(alias)
            await fs.symlink(other, alias)
          })
          expect(yield* formatter.prepare(target, "new draft").pipe(Effect.result)).toMatchObject({
            _tag: "Failure",
            failure: { _tag: "Environment.Failed", path: alias },
          })
          expect(yield* Effect.promise(() => fs.readFile(other, "utf8"))).toBe("unrelated")
        }),
      ),
    )

    it.live("selects the final extension for an approved case change while guarding the source", () =>
      withFormatter({ trusted: { command: append("'trusted'"), extensions: [".CASE"] } }, (formatter, directory) =>
        Effect.gen(function* () {
          const access = yield* FileAccess.Service
          const lower = path.join(directory, "doc.case")
          const upper = path.join(directory, "doc.CASE")
          yield* formatter.transform((editor) =>
            editor.set({
              name: "sandbox",
              project: { tmp: directory, workspace: directory },
              extensions: [".case"],
              enabled: Effect.succeed([
                "/bin/sh",
                "-c",
                'test "$(basename "$1")" = input.case && printf formatted > "$1"',
                "test",
                "$FILE",
              ]),
            }),
          )
          yield* Effect.promise(() => fs.writeFile(lower, "before"))
          const source = yield* access.resolve({ path: lower })
          const destination = yield* access.resolve({ path: upper })
          // Patch has already checked the alias before it supplies the final name.
          expect(yield* formatter.prepare(source, "draft", destination)).toBeUndefined()
          yield* Effect.promise(() => fs.rename(lower, upper))
          expect(yield* format(formatter, upper)).toBe(true)
          expect(yield* Effect.promise(() => fs.readFile(upper, "utf8"))).toBe("beforetrusted")

          const current = yield* access.resolve({ path: upper })
          const future = yield* access.resolve({ path: lower })
          expect(yield* formatter.prepare(current, "draft", future)).toBe("formatted")
          yield* Effect.promise(() => fs.writeFile(upper, "intervening edit"))
          expect(
            (yield* current.environment.files.write(current.absolute, Buffer.from("formatted")).pipe(Effect.result))
              ._tag,
          ).toBe("Failure")
          expect(yield* Effect.promise(() => fs.readFile(upper, "utf8"))).toBe("intervening edit")
        }),
      ),
    )
  }

  it.live("loads formatter state per directory", () =>
    withFormatter(false, (disabledFormatter, off) =>
      withFormatter(
        {
          isolated: {
            command: [process.execPath, "-e", "process.exit(0)", "$FILE"],
            extensions: [".isolated"],
          },
        },
        (enabledFormatter, on) =>
          Effect.gen(function* () {
            const offFile = path.join(off, "test.isolated")
            const onFile = path.join(on, "test.isolated")
            yield* Effect.promise(() => Promise.all([fs.writeFile(offFile, ""), fs.writeFile(onFile, "")]))
            const disabled = yield* format(disabledFormatter, offFile)
            const enabled = yield* format(enabledFormatter, onFile)
            expect(disabled).toBe(false)
            expect(enabled).toBe(true)
          }),
      ),
    ),
  )

  it.live("stops after the first matching formatter succeeds", () =>
    withFormatter(
      {
        first: {
          command: [
            process.execPath,
            "-e",
            "const fs = require('fs'); const file = process.argv.at(-1); fs.appendFileSync(file, 'A')",
            "$FILE",
          ],
          extensions: [".seq"],
        },
        second: {
          command: [
            process.execPath,
            "-e",
            "const fs = require('fs'); const file = process.argv.at(-1); fs.appendFileSync(file, 'B')",
            "$FILE",
          ],
          extensions: [".seq"],
        },
      },
      (formatter, directory) =>
        Effect.gen(function* () {
          const file = path.join(directory, "test.seq")
          yield* Effect.promise(() => fs.writeFile(file, "x"))
          expect(yield* format(formatter, file)).toBe(true)
          expect(yield* Effect.promise(() => fs.readFile(file, "utf8"))).toBe("xA")
        }),
    ),
  )

  it.live("tries the next matching formatter when the first fails", () =>
    withFormatter(
      {
        first: {
          command: [process.execPath, "-e", "process.exit(1)", "$FILE"],
          extensions: [".fallback"],
        },
        second: {
          command: [
            process.execPath,
            "-e",
            "const fs = require('fs'); const file = process.argv.at(-1); fs.appendFileSync(file, 'B')",
            "$FILE",
          ],
          extensions: [".fallback"],
        },
      },
      (formatter, directory) =>
        Effect.gen(function* () {
          const file = path.join(directory, "test.fallback")
          yield* Effect.promise(() => fs.writeFile(file, "x"))
          expect(yield* format(formatter, file)).toBe(true)
          expect(yield* Effect.promise(() => fs.readFile(file, "utf8"))).toBe("xB")
        }),
    ),
  )

  it.live("falls back only to trusted formatters after selecting an earlier trusted command", () =>
    withFormatter(false, (formatter, directory) =>
      Effect.gen(function* () {
        const access = yield* FileAccess.Service
        const writer = yield* FileWrite.Service
        const attempts = path.join(directory, "attempts")
        yield* formatter.transform((editor) => {
          editor.set({
            name: "missing",
            extensions: [".launch"],
            enabled: Effect.succeed([path.join(directory, "absent-command"), "$FILE"]),
          })
          editor.set({
            name: "unsuccessful",
            extensions: [".exit", ".alone"],
            enabled: Effect.succeed([
              process.execPath,
              "-e",
              "const fs = require('fs'), file = process.argv.at(-2); fs.copyFileSync(file, file + '.tmp'); fs.renameSync(file + '.tmp', file); fs.appendFileSync(process.argv.at(-1), 'x'); process.exit(1)",
              "$FILE",
              attempts,
            ]),
          })
          editor.set({
            name: "project",
            extensions: [".launch", ".exit", ".alone"],
            project: { tmp: directory, workspace: directory },
            enabled: Effect.die("unexpected project fallback"),
          })
          editor.set({
            name: "trusted",
            extensions: [".launch", ".exit"],
            enabled: Effect.succeed(append("' trusted'")),
          })
        })
        for (const extension of ["launch", "exit", "alone"]) {
          const file = path.join(directory, "note." + extension)
          const target = yield* access.resolve({ path: file })
          const saved = yield* writer.commit(target, "draft")
          expect(saved.formatted).toBe(extension === "alone" ? undefined : "draft trusted")
          const current = yield* target.environment.files.read(file)
          expect(new TextDecoder().decode(current.bytes)).toBe(extension === "alone" ? "draft" : "draft trusted")
        }
        expect(yield* Effect.promise(() => fs.readFile(attempts, "utf8"))).toBe("xx")
      }),
    ),
  )

  for (const change of ["alias", "parent", "file"] as const) {
    symlinkTest(`rejects a changed ${change} between trusted formatter attempts`, () =>
      withFormatter(false, (formatter, directory) =>
        Effect.gen(function* () {
          const parent = path.join(directory, "folder")
          const file = path.join(parent, "body")
          const alias = path.join(directory, "notes.test")
          const other = path.join(directory, "other")
          yield* Effect.promise(async () => {
            await fs.mkdir(parent)
            await fs.writeFile(file, "before")
            await fs.writeFile(other, "unrelated")
            await fs.symlink(file, alias)
          })
          yield* formatter.transform((editor) => {
            editor.set({
              name: "first",
              extensions: [".test"],
              enabled: Effect.succeed([
                process.execPath,
                "-e",
                "const fs = require('fs'), file = process.argv.at(-1); fs.writeFileSync(file + '.tmp', 'first'); fs.renameSync(file + '.tmp', file); process.exit(1)",
                "$FILE",
              ]),
            })
            editor.set({
              name: "second",
              extensions: [".test"],
              enabled: Effect.promise(async () => {
                expect(await fs.readFile(file, "utf8")).toBe("first")
                if (change === "alias") {
                  await fs.symlink(other, alias + ".new")
                  await fs.rename(alias + ".new", alias)
                } else {
                  if (change === "parent") {
                    await fs.rename(parent, parent + ".old")
                    await fs.mkdir(parent)
                    // The original inode alone must not authorize a new parent.
                    await fs.rename(path.join(parent + ".old", "body"), file)
                  } else {
                    await fs.rename(file, file + ".old")
                    await fs.writeFile(file, "new")
                  }
                }
                return append("'unexpected'")
              }),
            })
          })
          expect(yield* format(formatter, alias).pipe(Effect.result)).toMatchObject({
            _tag: "Failure",
            failure: { _tag: "Environment.Failed", path: alias },
          })
          expect(yield* Effect.promise(() => fs.readFile(other, "utf8"))).toBe("unrelated")
          expect(yield* Effect.promise(() => fs.readFile(file, "utf8"))).toBe(change === "file" ? "new" : "first")
        }),
      ),
    )
  }

  it.live("rebuilds formatter state and clears resolved commands", () =>
    withFormatter(false, (formatter, directory) =>
      Effect.gen(function* () {
        const command = { suffix: "A" }
        yield* formatter.transform((editor) => {
          const suffix = command.suffix
          editor.set({
            name: "reload",
            extensions: [".reload"],
            enabled: Effect.succeed([
              process.execPath,
              "-e",
              `const fs = require('fs'); const file = process.argv.at(-1); fs.appendFileSync(file, '${suffix}')`,
              "$FILE",
            ]),
          })
        })
        const file = path.join(directory, "test.reload")
        yield* Effect.promise(() => fs.writeFile(file, "x"))
        expect(yield* format(formatter, file)).toBe(true)

        command.suffix = "B"
        yield* formatter.reload()

        expect(yield* format(formatter, file)).toBe(true)
        expect(yield* Effect.promise(() => fs.readFile(file, "utf8"))).toBe("xAB")
      }),
    ),
  )

  it.live("does not cache a command resolved before reload", () =>
    withFormatter(false, (formatter, directory) =>
      Effect.gen(function* () {
        const resolving = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const command = { suffix: "A" }
        yield* formatter.transform((editor) => {
          const suffix = command.suffix
          const resolved = [
            process.execPath,
            "-e",
            `const fs = require('fs'); const file = process.argv.at(-1); fs.appendFileSync(file, '${suffix}')`,
            "$FILE",
          ]
          editor.set({
            name: "reload-race",
            extensions: [".race"],
            enabled:
              suffix === "A"
                ? Deferred.succeed(resolving, undefined).pipe(
                    Effect.andThen(Deferred.await(release)),
                    Effect.as(resolved),
                  )
                : Effect.succeed(resolved),
          })
        })
        const file = path.join(directory, "test.race")
        yield* Effect.promise(() => fs.writeFile(file, "x"))
        const first = yield* format(formatter, file).pipe(Effect.forkChild({ startImmediately: true }))
        yield* Deferred.await(resolving)

        command.suffix = "B"
        yield* formatter.reload()
        yield* Deferred.succeed(release, undefined)
        expect(yield* Fiber.join(first)).toBe(true)

        expect(yield* format(formatter, file)).toBe(true)
        expect(yield* Effect.promise(() => fs.readFile(file, "utf8"))).toBe("xAB")
      }),
    ),
  )
})
