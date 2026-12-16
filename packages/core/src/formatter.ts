export * as Formatter from "./formatter.js"

import { Context, Effect, Layer } from "effect"
import { ChildProcess } from "effect/process"
import path from "path"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { FSUtil } from "@opencode/util/fs-util"
import { AppProcess } from "@opencode/util/process"
import { Failed } from "./environment/files.js"
import { localBinding } from "./environment/local.js"
import { acceptFormatterReplacement, verifyFormatterTarget } from "./environment/secure-path.js"
import type { FileAccess } from "./file-access.js"
import { Location } from "./location.js"
import type { Info } from "./formatter/builtins.js"
import { formatProject } from "./formatter/project.js"
import { State } from "./state.js"

type Data = {
  formatters: Info[]
}

export type Editor = {
  set: (formatter: Info) => void
  remove: (name: string) => void
}

export interface Interface extends State.Transformable<Editor> {
  /** A verified case-only move supplies the final name separately from the write capability. */
  readonly prepare: (
    target: FileAccess.Target,
    content: string,
    destination?: FileAccess.Target,
  ) => Effect.Effect<string | undefined, Failed>
  /** Run trusted in-place commands only when no project output was prepared. */
  readonly file: (target: FileAccess.Target) => Effect.Effect<boolean, Failed>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/v2/Formatter") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const location = yield* Location.Service
    const processes = yield* AppProcess.Service
    const commands = new WeakMap<Info, string[] | false>()
    const state = State.create<Data, Editor>({
      name: "formatter",
      initial: () => ({ formatters: [] }),
      editor: (editor) => ({
        set: (formatter) => {
          const index = editor.formatters.findIndex((item) => item.name === formatter.name)
          if (index === -1) editor.formatters.push(formatter)
          else editor.formatters[index] = formatter
        },
        remove: (name) => {
          editor.formatters = editor.formatters.filter((formatter) => formatter.name !== name)
        },
      }),
    })

    const command = Effect.fnUntraced(function* (formatter: Info) {
      const cached = commands.get(formatter)
      if (cached !== undefined) return cached
      const result = yield* formatter.enabled
      if (result !== false) commands.set(formatter, result)
      return result
    })

    const prepare = Effect.fn("Formatter.prepare")(function* (
      target: FileAccess.Target,
      content: string,
      destination?: FileAccess.Target,
    ) {
      if (!target.environment.local) return undefined
      const local = localBinding(target.environment.files)
      if (!local || local.requested !== target.absolute || !FSUtil.contains(location.directory, target.absolute))
        return undefined
      // Match the authorized spelling, including the destination of a case
      // change. Use the canonical path only for containment and file access.
      if (
        destination &&
        (!destination.environment.local ||
          target.environment.id !== destination.environment.id ||
          target.absolute.toLowerCase() !== destination.absolute.toLowerCase() ||
          !FSUtil.contains(location.directory, destination.absolute))
      )
        return undefined
      const finalName = destination?.absolute ?? target.absolute
      const finalPath = destination
        ? path.join(path.dirname(local.canonical), path.basename(finalName))
        : local.canonical
      const extension = path.extname(finalName)
      const matching = state.get().formatters.filter((formatter) => formatter.extensions.includes(extension))
      if (!matching.some((formatter) => formatter.project)) return undefined
      for (const formatter of matching) {
        const enabled = yield* command(formatter)
        if (enabled === false) continue
        // Honor an earlier enabled in-place formatter's precedence.
        if (!formatter.project) return undefined
        if (
          !FSUtil.contains(formatter.project.workspace, local.canonical) ||
          !FSUtil.contains(formatter.project.workspace, finalPath)
        )
          continue
        const prepared = yield* formatProject(
          processes,
          target,
          formatter.project.tmp,
          enabled,
          content,
          formatter.environment,
          finalName,
        )
        if (prepared !== undefined) return prepared
      }
      return undefined
    })

    const file = Effect.fn("Formatter.file")(function* (target: FileAccess.Target) {
      // A formatter is the server's own child, acting on the server's own disk.
      if (!target.environment.local) return false
      const local = localBinding(target.environment.files)
      if (!local || local.requested !== target.absolute) return false
      const filepath = local.canonical
      const extension = path.extname(target.absolute)
      const matching = state
        .get()
        .formatters.filter((formatter) => !formatter.project && formatter.extensions.includes(extension))

      for (const formatter of matching) {
        const enabled = yield* command(formatter)
        if (enabled === false) continue
        yield* Effect.tryPromise({
          try: () => verifyFormatterTarget(local),
          catch: (cause) => new Failed({ path: target.absolute, cause }),
        })
        const cmd = enabled.map((argument) => argument.replace("$FILE", () => filepath))
        yield* Effect.logInfo("formatting file", { file: filepath, command: cmd })
        const result = yield* processes
          .run(
            ChildProcess.make(cmd[0], cmd.slice(1), {
              cwd: location.directory,
              env: formatter.environment,
              extendEnv: true,
              stdin: "ignore",
              stdout: "ignore",
              stderr: "ignore",
            }),
          )
          .pipe(
            Effect.catch((error) =>
              Effect.logError("failed to format file", {
                file: filepath,
                command: cmd,
                error: error.message,
              }).pipe(Effect.as(undefined)),
            ),
          )
        if (!result) continue
        // A trusted formatter can publish an atomic save before exiting
        // unsuccessfully. Validate that output now, before resolving a fallback.
        yield* Effect.tryPromise({
          try: () => acceptFormatterReplacement(local),
          catch: (cause) => new Failed({ path: target.absolute, cause }),
        })
        if (result.exitCode === 0) return true
        yield* Effect.logError("formatter exited unsuccessfully", {
          file: filepath,
          command: cmd,
          exitCode: result.exitCode,
        })
      }
      return false
    })

    return Service.of({ transform: state.transform, reload: state.reload, prepare, file })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [Location.node, AppProcess.node],
})
