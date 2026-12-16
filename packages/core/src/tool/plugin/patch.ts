export * as PatchTool from "./patch.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import { ToolFailure } from "@opencode/ai/effect"
import { FileDiff } from "@opencode/schema/file-diff"
import { Effect, Result, Schema } from "effect"
import { Bom } from "@opencode/util/bom"
import { Flag } from "../../flag.js"
import { toolFailure } from "../runtime.js"
import { Environment } from "../../environment/index.js"
import { localBinding } from "../../environment/local.js"
import { guardMoveSource, recordHardLinkMove, recordRecase, sameLocalEntry } from "../../environment/secure-path.js"
import { Formatter } from "../../formatter.js"
import { FileMutation } from "../../file-mutation.js"
import { FileAccess } from "../../file-access.js"
import { Patch } from "@opencode/util/patch"
import { Permission } from "../../permission.js"
import DESCRIPTION from "../patch.txt"
import GRAMMAR from "../patch-grammar.txt"
import { fileDiff } from "./file-diff.js"

export const name = "patch"

export const Input = Schema.Struct({
  patchText: Schema.String.annotate({
    description: "The full patch text describing add, update, and delete operations",
  }),
})

export const Output = Schema.Record(Schema.String, Schema.Never)

type Prepared =
  | (Extract<Patch.Hunk, { readonly type: "add" }> & {
      readonly target: FileAccess.Target
      readonly content: string
      readonly before: string
      readonly after: string
    })
  | (Extract<Patch.Hunk, { readonly type: "delete" }> & {
      readonly target: FileAccess.Target
      readonly before: string
      readonly after: string
    })
  | (Extract<Patch.Hunk, { readonly type: "update" }> & {
      readonly target: FileAccess.Target
      readonly content: string
      readonly before: string
      readonly after: string
      readonly moveTarget?: FileAccess.Target
    })

export const Plugin = {
  id: "opencode.tool.patch",
  effect: Effect.fn("PatchTool.Plugin")(function* (ctx: Context) {
    const access = yield* FileAccess.Service
    const fileMutation = yield* FileMutation.Service
    const formatter = yield* Formatter.Service
    const permission = yield* Permission.Service
    const flags = yield* Flag.Service

    yield* ctx.tool
      .transform((editor) =>
        editor.add({
          name,
          options: flags.current().full_codemode.enabled
            ? {
                codemode: {
                  pinned: true,
                  description:
                    "Apply multi-file edits inside `*** Begin Patch` ... `*** End Patch`. Start each operation with `*** Add File: <path>` (every content line prefixed with `+`), `*** Delete File: <path>`, or `*** Update File: <path>` (optional `*** Move to: <path>`, then `@@ [context]` hunks with space/`-`/`+` line prefixes).",
                },
                permission: "edit",
              }
            : { codemode: false, permission: "edit" },
          description: DESCRIPTION,
          input: Input,
          freeform: { type: "lark", grammar: GRAMMAR },
          output: Output,
          execute: (input, context) => {
            const completed: string[] = []
            const parsed = Patch.parse(input.patchText)
            // The lock is taken before any path resolves, because resolving asks for approval one hunk at a time.
            // The lock locates each typed path, so one that names a machine locks on that machine.
            const lockTargets = Result.isSuccess(parsed)
              ? parsed.success.flatMap((hunk) => [
                  hunk.path,
                  ...(hunk.type === "update" && hunk.movePath ? [hunk.movePath] : []),
                ])
              : []
            const fail = (operation: string, error: unknown, hunkCount?: number) => {
              const reason = `${operation}: ${errorMessage(error)}`
              const progress = completed.length
                ? `${reason.endsWith(".") ? "" : "."} Completed before failure: ${completed.join(", ")}`
                : ""
              if (!hunkCount || hunkCount === 1) return new ToolFailure({ message: reason + progress })
              const stopped = completed.length + 1
              const recovery = [`Patch stopped at hunk ${stopped} of ${hunkCount}.`]
              if (completed.length) recovery.push("Earlier changes were not rolled back.")
              if (stopped < hunkCount) recovery.push("Later hunks did not run.")
              recovery.push(
                "Inspect the current files and rebuild only the remaining changes. Do not replay the original patch.",
              )
              return new ToolFailure({ message: `${reason}${progress}\n${recovery.join(" ")}` })
            }
            return Effect.gen(function* () {
              if (!input.patchText) return yield* new ToolFailure({ message: "patchText is required" })
              const hunks = yield* Effect.fromResult(parsed).pipe(
                Effect.mapError((error) => new ToolFailure({ message: `patch verification failed: ${error.message}` })),
              )
              if (hunks.length === 0) {
                return yield* new ToolFailure({ message: "patch rejected: empty patch" })
              }
              const prepared: Prepared[] = []
              const updates = new Map<
                string,
                { target: FileAccess.Target; content: string | null; final?: Prepared; staged?: boolean }
              >()
              const resolveTarget = Effect.fnUntraced(function* (value: string) {
                const target = yield* access.resolve({ path: value, kind: "file" })
                // Repeated hunks must share the same approved file identity, including a file
                // created or removed by an earlier hunk of this patch. A successful
                // removal transitions its original binding to exclusive creation.
                const previous = updates.get(FileAccess.key(target))
                if (previous) return previous.target
                if (!target.externalDirectory) return target
                yield* access.authorizeExternal([target], context, {
                  filepath: target.absolute,
                  parentDir: target.externalDirectory.directory,
                })
                return target
              })
              for (const hunk of hunks) {
                yield* Effect.gen(function* () {
                  const target = yield* resolveTarget(hunk.path)
                  const file = FileAccess.key(target)
                  if (hunk.type === "add") {
                    prepared.push({
                      ...hunk,
                      target,
                      content: hunk.contents,
                      before: "",
                      after: Bom.split(hunk.contents).text,
                    })
                    updates.set(file, { target, content: hunk.contents, final: prepared.at(-1) })
                    return
                  }
                  if (hunk.type === "delete") {
                    const previous = updates.get(file)?.content
                    if (previous === null) {
                      return yield* new ToolFailure({
                        message: `patch verification failed: Failed to delete ${target.resource}: file does not exist`,
                      })
                    }
                    const before =
                      previous !== undefined
                        ? Bom.split(previous).text
                        : (yield* FileMutation.readText(target.environment.files, target.absolute).pipe(
                            Effect.mapError(
                              (error) =>
                                new ToolFailure({
                                  message: `patch verification failed: Failed to delete ${target.resource}: ${errorMessage(error)}`,
                                }),
                            ),
                          )).text
                    prepared.push({ ...hunk, target, before, after: "" })
                    updates.set(file, { target, content: null })
                    return
                  }
                  const previous = updates.get(file)?.content
                  if (previous === null) {
                    return yield* new ToolFailure({
                      message: `patch verification failed: Failed to read file to update ${target.absolute}: file does not exist`,
                    })
                  }
                  const original =
                    previous ??
                    (yield* Effect.gen(function* () {
                      const content = yield* FileMutation.readEditableText(
                        target.environment.files,
                        target.absolute,
                      ).pipe(
                        Effect.mapError(
                          (error) =>
                            new ToolFailure({
                              message: `patch verification failed: Failed to read file to update ${target.absolute}: ${errorMessage(error)}`,
                            }),
                        ),
                      )
                      return Bom.join(content.text, content.bom)
                    }))
                  const before = Bom.split(original).text
                  const update = yield* Effect.try({
                    try: () => Patch.derive(hunk.path, hunk.chunks, original),
                    catch: (error) => new ToolFailure({ message: `patch verification failed: ${errorMessage(error)}` }),
                  })
                  const move = hunk.movePath ? yield* resolveTarget(hunk.movePath) : undefined
                  const moveTarget = move && FileAccess.key(move) !== file ? move : undefined
                  const next = Patch.joinBom(update.content, update.bom)
                  prepared.push({
                    ...hunk,
                    target,
                    content: next,
                    before,
                    after: update.content,
                    moveTarget,
                  })
                  if (moveTarget) {
                    updates.set(file, { target, content: null })
                    updates.set(FileAccess.key(moveTarget), {
                      target: moveTarget,
                      content: next,
                      final: prepared.at(-1),
                    })
                  } else {
                    updates.set(file, { target, content: next, final: prepared.at(-1) })
                  }
                }).pipe(Effect.mapError(toolFailure(`Unable to prepare patch at ${hunk.path}`)))
              }

              const patchFiles = prepared.map((change) => patchFile(change))
              const targets = prepared.flatMap((change) => [
                change.target,
                ...(change.type === "update" && change.moveTarget ? [change.moveTarget] : []),
              ])
              yield* permission.assert({
                action: "edit",
                resources: [...new Set(targets.flatMap(FileAccess.resources))],
                save: [...new Set(targets.map(FileAccess.always))],
                metadata: {
                  filepath: targets.map((target) => target.resource).join(", "),
                  diff: patchFiles.map((file) => `${file.patch}\n`).join(""),
                  files: patchFiles,
                },
                ...Permission.invocation(context),
              })

              yield* Effect.forEach(
                prepared,
                (change) =>
                  Effect.gen(function* () {
                    const moveTarget = change.type === "update" ? change.moveTarget : undefined
                    const target = moveTarget ?? change.target
                    // Only aliases of one existing entry may be written and renamed in place.
                    // Distinct entries can have case-equivalent names on a case-sensitive filesystem.
                    const source = localBinding(change.target.environment.files)
                    const destination = localBinding(target.environment.files)
                    const recased =
                      moveTarget !== undefined &&
                      moveTarget.environment.id === change.target.environment.id &&
                      moveTarget.absolute.toLowerCase() === change.target.absolute.toLowerCase() &&
                      (!source ||
                        (destination &&
                          (yield* Effect.tryPromise(() => sameLocalEntry(source, destination)).pipe(
                            Effect.mapError((error) => fail(`Failed to compare ${target.resource}`, error)),
                          )))) &&
                      (yield* change.target.environment.files.stat(change.target.absolute).pipe(
                        Effect.map((info) => info.type === "file"),
                        Effect.orElseSucceed(() => false),
                      )) &&
                      (yield* moveTarget.environment.files.stat(moveTarget.absolute).pipe(
                        Effect.as(true),
                        Effect.orElseSucceed(() => false),
                      ))
                    let shared = false
                    if (change.type === "delete")
                      yield* change.target.environment.files
                        .remove(change.target.absolute)
                        .pipe(Effect.mapError((error) => fail(`Failed to delete ${change.target.resource}`, error)))
                    if (change.type !== "delete") {
                      const written = recased ? change.target : target
                      // Only the final hunk for a surviving file is formatted.
                      const update = updates.get(FileAccess.key(target))
                      let content = change.content
                      if (update?.final === change) {
                        const output = yield* formatter
                          .prepare(written, content, recased ? target : undefined)
                          .pipe(
                            Effect.mapError((error) =>
                              fail(`Failed to format ${target.resource}`, error, prepared.length),
                            ),
                          )
                        if (output !== undefined) {
                          content = output
                          update.staged = true
                        }
                      }
                      const removal =
                        moveTarget && source
                          ? yield* Effect.tryPromise({
                              try: () => guardMoveSource(source, recased ? source : destination),
                              catch: (error) =>
                                fail(
                                  `Failed to move ${change.target.resource} to ${target.resource}. Inspect both paths before retrying`,
                                  error,
                                  prepared.length,
                                ),
                            })
                          : undefined
                      // The guarded save can still reject an intervening edit after staging.
                      const guarded = update?.staged || (recased ? source : destination)?.expectedWrite
                      yield* written.environment.files
                        .write(written.absolute, new TextEncoder().encode(content))
                        .pipe(
                          Effect.mapError((error) =>
                            fail(`Failed to write ${written.resource}`, error, guarded ? prepared.length : undefined),
                          ),
                        )
                      if (source && removal && !recased) {
                        source.expectedRemoval = removal.file
                        shared = !source.link && removal === destination
                      }
                    }
                    if (moveTarget && recased) {
                      yield* change.target.environment.files
                        .move(change.target.absolute, moveTarget.absolute)
                        .pipe(
                          Effect.mapError((error) =>
                            fail(
                              `Wrote edits to the original file at ${change.target.resource} but could not rename it to ${moveTarget.resource}. Inspect both paths and their contents before retrying`,
                              error,
                            ),
                          ),
                        )
                    }
                    if (moveTarget && !recased)
                      yield* change.target.environment.files
                        .remove(change.target.absolute)
                        .pipe(
                          Effect.mapError((error) =>
                            fail(
                              `Wrote ${moveTarget.resource} but failed to remove ${change.target.resource}`,
                              error,
                              prepared.length,
                            ),
                          ),
                        )
                    completed.push(moveTarget ? `${change.target.resource} -> ${moveTarget.resource}` : target.resource)
                    if ((recased || shared) && source && destination)
                      yield* Effect.tryPromise({
                        try: () => (recased ? recordRecase(source, destination) : recordHardLinkMove(destination)),
                        catch: (error) =>
                          fail(
                            `${recased ? "Renamed" : "Moved"} ${change.target.resource} to ${target.resource} but could not verify the result. Inspect both paths and their contents before retrying`,
                            error,
                          ),
                      })
                  }),
                { discard: true },
              )
              const formatted = new Map<string, string>()
              yield* Effect.forEach(
                [...updates.values()].flatMap((update) => (update.content === null ? [] : [update.target])),
                (target) =>
                  Effect.gen(function* () {
                    const current = yield* FileMutation.readText(target.environment.files, target.absolute).pipe(
                      Effect.mapError((error) => fail(`Failed to read ${target.absolute}`, error)),
                    )
                    formatted.set(
                      FileAccess.key(target),
                      !updates.get(FileAccess.key(target))?.staged &&
                        (yield* formatter
                          .file(target)
                          .pipe(Effect.mapError((error) => fail(`Failed to format ${target.resource}`, error))))
                        ? yield* FileMutation.syncTextBom(target.environment.files, target.absolute, current.bom).pipe(
                            Effect.mapError((error) => fail(`Failed to sync ${target.absolute}`, error)),
                          )
                        : current.text,
                    )
                  }),
                { discard: true },
              )
              const files = prepared.map((change) => {
                if (change.type === "delete") return patchFile(change)
                const target = change.type === "update" && change.moveTarget ? change.moveTarget : change.target
                return patchFile(change, formatted.get(FileAccess.key(target)))
              })
              return {
                // The multi-file patch contract intentionally leaves structured output empty.
                output: {},
                content: [
                  "Success. Updated the following files:",
                  ...files.map(
                    (file) => `${file.status === "added" ? "A" : file.status === "deleted" ? "D" : "M"} ${file.file}`,
                  ),
                ].join("\n"),
                metadata: { files },
              }
            }).pipe(fileMutation.withLock(lockTargets), Effect.mapError(toolFailure("Unable to apply patch")))
          },
        }),
      )
      .pipe(Effect.orDie)
  }),
}

function errorMessage(error: unknown) {
  if (error instanceof Environment.NotFound) return "file does not exist"
  if (error instanceof Environment.WrongKind)
    return error.actual === "directory" ? "path is a directory" : `path is ${error.actual}`
  if (error instanceof Environment.Failed) return errorMessage(error.cause)
  return error instanceof Error ? error.message : String(error)
}

function patchFile(change: Prepared, after = change.after): typeof FileDiff.Info.Type {
  const target = (change.type === "update" ? change.moveTarget : undefined)?.resource ?? change.target.resource
  const diff = fileDiff(
    change.target.absolute,
    change.before,
    after,
    change.type === "add" ? "added" : change.type === "delete" ? "deleted" : "modified",
  )
  return {
    ...diff,
    file: target,
    patch: trimDiff(diff.patch),
  }
}

function trimDiff(diff: string) {
  const lines = diff.split("\n")
  const content = lines.filter(
    (line) =>
      (line.startsWith("+") || line.startsWith("-") || line.startsWith(" ")) &&
      !line.startsWith("---") &&
      !line.startsWith("+++"),
  )
  if (content.length === 0) return diff
  const indent = content.reduce((result, line) => {
    const value = line.slice(1)
    if (value.trim().length === 0) return result
    return Math.min(result, value.match(/^(\s*)/)?.[1].length ?? result)
  }, Infinity)
  if (indent === Infinity || indent === 0) return diff
  return lines
    .map((line) => {
      if (
        (line.startsWith("+") || line.startsWith("-") || line.startsWith(" ")) &&
        !line.startsWith("---") &&
        !line.startsWith("+++")
      ) {
        return line[0] + line.slice(1 + indent)
      }
      return line
    })
    .join("\n")
}
