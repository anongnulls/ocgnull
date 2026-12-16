import fs from "node:fs/promises"
import path from "node:path"
import { Effect, Stream } from "effect"
import { ChildProcess } from "effect/process"
import { Bom } from "@opencode/util/bom"
import type { AppProcess } from "@opencode/util/process"
import type { FileAccess } from "../file-access.js"
import { Failed } from "../environment/files.js"
import { localBinding, writeTargetStream } from "../environment/local.js"
import { readWorkspaceFile } from "../environment/secure-path.js"

const limit = 8 * 1024 * 1024

// No project-controlled environment is passed to the sandbox launcher itself.
function sandbox(directory: string, command: string[]) {
  if (process.platform === "linux") {
    return [
      "/usr/bin/bwrap",
      "--unshare-all",
      "--die-with-parent",
      "--new-session",
      "--ro-bind",
      "/usr",
      "/usr",
      "--ro-bind",
      "/bin",
      "/bin",
      "--ro-bind",
      "/lib",
      "/lib",
      "--ro-bind-try",
      "/lib64",
      "/lib64",
      "--dev",
      "/dev",
      "--proc",
      "/proc",
      "--bind",
      directory,
      directory,
      "--chdir",
      directory,
      "--",
      ...command,
    ]
  }
  if (process.platform === "darwin") {
    return [
      "/usr/bin/sandbox-exec",
      "-D",
      "STAGE=" + directory,
      "-p",
      `
      (version 1)
      (deny default)
      (allow process-exec process-fork sysctl-read)
      ; The macOS loader opens the root directory during startup.
      (allow file-read-data (literal "/"))
      (allow file-read* (subpath "/usr") (subpath "/bin") (subpath "/System") (subpath "/opt/homebrew") (literal "/dev/null"))
      (allow file-read* file-write* (subpath (param "STAGE")))
    `,
      ...command,
    ]
  }
}

// Only a disposable copy is visible to an approved project command. Copy the
// result back through the same file capability used by the original edit.
const stage = Effect.fn("Formatter.stage")(
  function* (
    processes: Pick<AppProcess.Interface, "run">,
    target: FileAccess.Target,
    tmp: string,
    command: string[],
    environment: Record<string, string> = {},
  ) {
    if (
      !command[0] ||
      command[0].startsWith("-") ||
      Object.keys(environment).some((key) => !["LANG", "LC_ALL", "NO_COLOR", "FORCE_COLOR"].includes(key))
    )
      return undefined
    const files = target.environment.files
    const input = yield* files.read(target.absolute, { offset: 0, length: limit + 1 })
    if (input.bytes.byteLength > limit || input.info.size > limit) return undefined
    return yield* Effect.acquireUseRelease(
      Effect.tryPromise(() => fs.mkdtemp(path.join(tmp, "format-"))),
      (directory) =>
        Effect.gen(function* () {
          const file = path.join(directory, "input" + path.extname(localBinding(files)?.canonical ?? target.absolute))
          const argv = command.map((arg) => arg.replaceAll("$FILE", () => file))
          const cmd = sandbox(directory, argv)
          const env = {
            PATH: process.platform === "darwin" ? "/usr/bin:/bin:/opt/homebrew/bin" : "/usr/bin:/bin",
            ...environment,
            HOME: directory,
            TMPDIR: directory,
          }
          if (!cmd) return undefined
          yield* Effect.tryPromise(() => fs.writeFile(file, input.bytes, { flag: "wx", mode: 0o600 }))
          const result = yield* processes.run(
            ChildProcess.make(cmd[0], cmd.slice(1), {
              cwd: directory,
              extendEnv: false,
              env,
              stdin: "ignore",
              stdout: "ignore",
              stderr: "ignore",
            }),
            { timeout: "30 seconds" },
          )
          if (result.exitCode !== 0) return undefined
          const output = yield* Effect.tryPromise(() => readWorkspaceFile(directory, file, limit))
          // Include BOM reconciliation in the transaction so the caller does not
          // need a second, in-place write after the atomic replacement.
          return { input: input.bytes, output: Buffer.from(Bom.join(output, Bom.has(input.bytes))) }
        }),
      (directory) => Effect.tryPromise(() => fs.rm(directory, { recursive: true, force: true })).pipe(Effect.ignore),
    )
  },
  Effect.orElseSucceed(() => undefined),
)

export const formatProject = Effect.fn("Formatter.project")(function* (
  processes: Pick<AppProcess.Interface, "run">,
  target: FileAccess.Target,
  tmp: string,
  command: string[],
  environment?: Record<string, string>,
) {
  const files = target.environment.files
  const local = localBinding(files)
  if (!local || local.requested !== target.absolute) return false
  const staged = yield* stage(processes, target, tmp, command, environment)
  if (!staged) return false

  const verify = Effect.gen(function* () {
    const current = yield* files
      .read(target.absolute, { offset: 0, length: limit + 1 })
      .pipe(Effect.mapError((cause) => new Failed({ path: target.absolute, cause })))
    if (current.info.size !== staged.input.length || !Buffer.from(current.bytes).equals(staged.input)) {
      return yield* new Failed({ path: target.absolute, cause: new Error("File changed during formatting") })
    }
  })
  if (staged.output.equals(staged.input)) {
    yield* verify
    return true
  }
  // Recheck the snapshot after staging the replacement. Abort before rename
  // on a concurrent edit and propagate commit errors to the original writer.
  const chunks = Stream.concat(Stream.succeed(staged.output), Stream.fromEffectDrain(verify))
  yield* writeTargetStream(target.absolute, chunks, local, true)
  return true
})
