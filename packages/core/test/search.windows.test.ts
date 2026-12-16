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
        const bind = Effect.fnUntraced(function* (name: string) {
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
        const root = yield* bind(".")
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
        const single = yield* bind("src/index.ts")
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
