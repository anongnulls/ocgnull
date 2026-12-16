import fs from "node:fs/promises"
import { Effect, PlatformError, Stream } from "effect"
import type { FileAccess } from "../file-access.js"
import { localBinding } from "../environment/local.js"
import { openFile, openTargetDirectory } from "../environment/secure-path.js"

// Pass paths as parameters, never as sandbox source. The loader needs the
// system libraries and, for packaged rg, its local package manager libraries.
const profile = `(version 1)
(deny default)
(allow process-exec (literal (param "RG")))
(allow sysctl-read)
(allow file-read-metadata)
; The macOS loader opens the root directory during startup.
(allow file-read-data (literal "/"))
(allow file-read* (subpath (param "ROOT")) (literal (param "RG")))
(allow file-read* file-map-executable
  (subpath "/usr/lib") (subpath "/System/Library")
  (subpath "/opt/homebrew/Cellar") (subpath "/usr/local/Cellar")
  (literal (param "RG")))`

function launch(command: string, args: string[], fd: number, root?: string) {
  if (process.platform === "linux") {
    // Bind the verified descriptor, never re-open the directory by name.
    return Bun.spawn(
      [
        "/usr/bin/bwrap",
        "--unshare-all",
        "--die-with-parent",
        "--new-session",
        "--clearenv",
        ...(root ? ["--ro-bind-fd", "3", "/workspace", "--chdir", "/workspace"] : []),
        "--ro-bind",
        command,
        "/rg",
        "--ro-bind",
        "/lib",
        "/lib",
        "--ro-bind-try",
        "/lib64",
        "/lib64",
        "--",
        "/rg",
        ...args,
      ],
      { cwd: "/", env: {}, stdio: [root ? "ignore" : fd, "pipe", "pipe", ...(root ? [fd] : [])] },
    )
  }
  if (process.platform === "darwin") {
    return Bun.spawn(
      [
        "/usr/bin/sandbox-exec",
        "-D",
        `ROOT=${root ?? "/dev/null"}`,
        "-D",
        `RG=${command}`,
        "-p",
        profile,
        command,
        ...args,
      ],
      { cwd: root ?? "/", env: {}, stdio: [root ? "ignore" : fd, "pipe", "pipe"] },
    )
  }
  throw new Error("Restricted search is unavailable on this platform")
}

function stream(source: ReadableStream<Uint8Array>) {
  return Stream.fromReadableStream({
    evaluate: () => source,
    onError: (cause) => PlatformError.systemError({ _tag: "Unknown", module: "Ripgrep", method: "read", cause }),
  })
}

/** Local agent searches must not fall back to an ambient child process. */
export const restrictedSearch = Effect.fnUntraced(function* (
  target: FileAccess.Target,
  command: string,
  args: string[],
  file: boolean,
) {
  const child = yield* Effect.acquireRelease(
    Effect.tryPromise(async () => {
      if (!target.environment.local) throw new Error("Restricted search requires a local workspace")
      const local = localBinding(target.environment.files)
      if (!local || local.requested !== target.absolute || (file ? !local.file?.isFile() : !local.file?.isDirectory()))
        throw new Error("Missing approved search target")
      // A single-file grep reads only the approved descriptor on stdin.
      const handle = file ? await openFile(local, "read") : await openTargetDirectory(local)
      try {
        return launch(await fs.realpath(command), args, handle.fd, file ? undefined : local.canonical)
      } finally {
        await handle.close()
      }
    }),
    (child) =>
      Effect.promise(async () => {
        if (child.exitCode === null) child.kill("SIGKILL")
        await child.exited
      }),
  )
  return {
    stdout: stream(child.stdout),
    stderr: stream(child.stderr),
    exitCode: Effect.tryPromise(() => child.exited),
  }
})
