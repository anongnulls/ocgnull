import { expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Effect } from "effect"
import { ChildProcessSpawner } from "effect/process"
import { localID } from "@opencode/schema/environment"
import { AbsolutePath, RelativePath } from "@opencode/core/schema"
import { bindLocalPath, localFiles } from "@opencode/core/environment/local"
import { windowsGlob, windowsGrep, PatternError } from "@opencode/core/ripgrep/windows"
import { tmpdirScoped } from "./fixture/tmpdir"

const bind = Effect.fnUntraced(function* (directory: string, name: string) {
  const absolute = AbsolutePath.make(path.resolve(directory, name))
  const { files } = yield* bindLocalPath(localFiles, absolute)
  return {
    absolute,
    resource: name,
    environment: {
      local: true,
      id: localID,
      available: true,
      files,
      path,
      spawner: ChildProcessSpawner.make(() => Effect.die("unexpected child")),
      spawnToFile: () => Effect.die("unexpected child"),
    },
  }
})

test("Windows search backend checks bound children without starting an ambient process", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const { path: directory } = yield* tmpdirScoped()
        const outside = yield* tmpdirScoped()
        yield* Effect.promise(async () => {
          await fs.mkdir(path.join(directory, "src"))
          await fs.writeFile(path.join(directory, ".gitignore"), "*.txt\n")
          await fs.mkdir(path.join(directory, "private"))
          await fs.mkdir(path.join(directory, ".git"))
          await fs.writeFile(path.join(directory, "src", "index.ts"), "one\né Needle.\nneedle\n")
          for (const name of [".env", "private/key.ts", ".git/ref.ts", "readme.txt"])
            await fs.writeFile(path.join(directory, name), "needle")
          await fs.writeFile(path.join(outside.path, "outside.ts"), "needle")
          await fs.symlink(outside.path, path.join(directory, "alias"), "junction")
        })
        const root = yield* bind(directory, ".")
        const input = {
          readable: (name: string) => Effect.succeed(name !== ".env" && !name.startsWith("private/")),
          environment: root.environment,
          cwd: directory,
          limit: 10,
        }
        const preview = (value: { text: string }) => value.text
        const entries = yield* windowsGlob({ ...input, pattern: "**/*.ts", hidden: true }, root)
        expect(entries.map((e) => e.path)).toEqual([RelativePath.make("src/index.ts")])
        const all = yield* windowsGrep({ ...input, pattern: "needle", caseSensitive: false }, root, preview, 100)
        expect(all.map((match) => match.line)).toEqual([2, 3])
        const matches = yield* windowsGrep(
          { ...input, include: "*.ts", pattern: "nee[d]le", caseSensitive: false, limit: 1 },
          root,
          preview,
          100,
        )
        expect(matches).toMatchObject([
          {
            entry: { path: "src/index.ts" },
            line: 2,
            offset: 4,
            text: "é Needle.\n",
            submatches: [{ text: "Needle", start: 3, end: 9 }],
          },
        ])
        expect(yield* Effect.flip(windowsGrep({ ...input, pattern: "[" }, root, preview, 100))).toBeInstanceOf(
          PatternError,
        )
        const single = yield* bind(directory, "src/index.ts")
        const fileInput = {
          ...input,
          environment: single.environment,
          file: "index.ts",
          pattern: "Needle.",
          literal: true,
        }
        expect(yield* windowsGrep(fileInput, single, preview, 100)).toHaveLength(1)
        yield* Effect.promise(() => fs.writeFile(single.absolute, "a".repeat(65534) + "\né Needle."))
        expect(yield* windowsGrep(fileInput, single, preview, 100)).toMatchObject([
          { line: 2, offset: 65535, text: "é Needle." },
        ])
        yield* Effect.promise(() => fs.rename(single.absolute, single.absolute + ".old"))
        yield* Effect.promise(() => fs.writeFile(single.absolute, "Needle."))
        expect(yield* Effect.isFailure(windowsGrep(fileInput, single, preview, 100))).toBe(true)
      }),
    ),
  ))

test("Windows globs and includes prune ignored directories but override file exclusions", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const { path: directory } = yield* tmpdirScoped()
        yield* Effect.promise(async () => {
          await fs.mkdir(path.join(directory, ".git"))
          await fs.mkdir(path.join(directory, "vendor"))
          await fs.writeFile(path.join(directory, ".gitignore"), "vendor/\ntop.ts\n")
          await fs.writeFile(path.join(directory, "vendor", "a.ts"), "needle")
          await fs.writeFile(path.join(directory, "top.ts"), "needle")
        })
        const root = yield* bind(directory, ".")
        const input = { environment: root.environment, cwd: directory, limit: 10, readable: () => Effect.succeed(true) }
        const preview = (value: { text: string }) => value.text
        const entries = yield* windowsGlob({ ...input, pattern: "**/*.ts" }, root)
        expect(entries.map((e) => e.path)).toEqual([RelativePath.make("top.ts")])
        const matches = yield* windowsGrep({ ...input, include: "**/*.ts", pattern: "needle" }, root, preview, 100)
        expect(matches.map((m) => m.entry.path)).toEqual([RelativePath.make("top.ts")])
        expect(yield* windowsGrep({ ...input, pattern: "needle" }, root, preview, 100)).toHaveLength(0)
      }),
    ),
  ))

for (const [pattern, expected] of [
  ["(?i)needle", [1, 2]],
  ["(?P<x>needle)", [2]],
  ["(?i)(?P<x>need)le", [1, 2]],
  ["(?i)need(?-i)le", [1, 2]],
  ["(?i:needle)", [1, 2]],
  ["N(?i)eed|NEEDLE", [1, 2]],
  ["(?:(?i)n)eedle", [1, 2]],
  ["(?i)n(?-i)EEDLE", []],
  ["(?i)^NEEDLE$", [1, 2]],
  ["\\(\\?i\\)literal", [3]],
] as const) {
  test("Windows grep accepts ripgrep pattern " + pattern, () =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { path: directory } = yield* tmpdirScoped()
          const file = "text"
          yield* Effect.promise(() => fs.writeFile(path.join(directory, file), "Needle\nneedle\n(?i)literal\n"))
          const root = yield* bind(directory, file)
          const input = { environment: root.environment, cwd: directory, limit: 10, file, pattern }
          const matches = yield* windowsGrep(input, root, (value) => value.text, 100)
          expect(matches.map((m) => m.line)).toEqual([...expected])
        }),
      ),
    ),
  )
}

for (const encoding of ["utf16le", "utf16be", "utf8"] as const) {
  test("Windows grep decodes a " + encoding + " BOM before binary filtering", () =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { path: directory } = yield* tmpdirScoped()
          const file = "encoded.txt"
          // The first UTF-16 chunk ends between the two surrogate code units.
          const text = "\ufeffneedle\n" + "a".repeat(32759) + "🦀\n猫🦀needle"
          const data = Buffer.from(text, encoding === "utf8" ? "utf8" : "utf16le")
          if (encoding === "utf16be") data.swap16()
          yield* Effect.promise(() => fs.writeFile(path.join(directory, file), data))
          const root = yield* bind(directory, file)
          const input = { environment: root.environment, cwd: directory, limit: 10, file, pattern: "needle" }
          const matches = yield* windowsGrep(input, root, (value) => value.text, 100)
          expect(matches).toMatchObject([
            { line: 1, offset: 0, text: "needle\n", submatches: [{ start: 0, end: 6 }] },
            { line: 3, offset: 32771, text: "猫🦀needle", submatches: [{ start: 7, end: 13 }] },
          ])

          const binary = Buffer.from("\ufeffneedle\0tail", encoding === "utf8" ? "utf8" : "utf16le")
          if (encoding === "utf16be") binary.swap16()
          yield* Effect.promise(() => fs.writeFile(root.absolute, binary))
          expect(yield* windowsGrep(input, root, (value) => value.text, 100)).toHaveLength(0)
        }),
      ),
    ),
  )
}
