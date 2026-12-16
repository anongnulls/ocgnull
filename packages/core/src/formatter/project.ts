import fs from "node:fs/promises"
import path from "node:path"
import { Effect } from "effect"
import { ChildProcess } from "effect/process"
import { Bom } from "@opencode/util/bom"
import type { AppProcess } from "@opencode/util/process"
import type { FileAccess } from "../file-access.js"
import { Failed } from "../environment/files.js"
import { localBinding } from "../environment/local.js"
import { checkedStat, readWorkspaceFile } from "../environment/secure-path.js"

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

// A project command sees only a disposable copy of the proposed text. It
// never needs a second write to the live file after the approved save.
const stage = Effect.fn("Formatter.stage")(
  function* (
    processes: Pick<AppProcess.Interface, "run">,
    target: FileAccess.Target,
    tmp: string,
    command: string[],
    content: string,
    environment: Record<string, string> = {},
  ) {
    if (
      !command[0] ||
      command[0].startsWith("-") ||
      Object.keys(environment).some((key) => !["LANG", "LC_ALL", "NO_COLOR", "FORCE_COLOR"].includes(key))
    )
      return undefined
    const files = target.environment.files
    if (Buffer.byteLength(content) > limit) return undefined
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
          yield* Effect.tryPromise(() => fs.writeFile(file, content, { flag: "wx", mode: 0o600 }))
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
          return Bom.join(output, Bom.split(content).bom)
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
  content: string,
  environment?: Record<string, string>,
) {
  const local = localBinding(target.environment.files)
  if (!local || local.requested !== target.absolute) return undefined
  // Recheck even if the command failed. Falling back to the original proposal
  // must not discard edits made while waiting for the sandbox. A missing file
  // is created exclusively by the original writer.
  const snapshot = () =>
    Effect.tryPromise({
      try: () => checkedStat(local, true),
      catch: (cause) => new Failed({ path: target.absolute, cause }),
    })
  const before = local.file ? yield* snapshot() : undefined
  const prepared = yield* stage(processes, target, tmp, command, content, environment)
  if (before) {
    const after = yield* snapshot()
    if (before.ctimeNs !== after.ctimeNs || before.mtimeNs !== after.mtimeNs || before.size !== after.size) {
      return yield* new Failed({ path: target.absolute, cause: new Error("File changed during formatting") })
    }
    // Carry the first attempt's version through any fallback formatter and
    // intervening BOM reads to the descriptor check in the original save.
    local.expectedWrite ??= before
  }
  return prepared
})
