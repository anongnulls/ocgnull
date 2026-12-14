import { existsSync, lstatSync } from "node:fs"
import path from "node:path"

// Keep the database and SQLite's companion files in the same profile.
function profileFile(data: string, name: string) {
  const file = path.resolve(data, name)
  const relative = path.relative(data, file)
  if (!relative || path.isAbsolute(relative) || relative === ".." || relative.startsWith(".." + path.sep)) {
    throw new Error("OCGNULL_DB must be a file inside the profile data directory or :memory:")
  }
  const checkLink = (entry: string) => {
    if (lstatSync(entry, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error("Database paths cannot contain symbolic links")
    }
  }
  let directory = path.resolve(data)
  for (const component of relative.split(path.sep)) {
    checkLink(directory)
    directory = path.join(directory, component)
  }
  for (const suffix of ["", "-wal", "-shm", "-journal"]) checkLink(file + suffix)
  return file
}

// Earlier builds used different names inside this same data directory. Reopen
// an existing store in place so its WAL stays attached and no files are copied.
function namedFile(data: string, suffix: string, local = false) {
  const current = profileFile(data, `ocgnull${suffix}.db`)
  if (existsSync(current)) return current
  const previous = local ? ["opencode-local.db", "opencode.db"] : [`opencode${suffix}.db`]
  for (const name of previous) {
    const file = path.join(data, name)
    if (lstatSync(file, { throwIfNoEntry: false })) return profileFile(data, name)
  }
  return current
}

export function profileDatabase(data: string, channel: string, env: NodeJS.ProcessEnv = process.env) {
  if (env.OCGNULL_DB === ":memory:") return ":memory:"
  if (env.OCGNULL_DB) return profileFile(data, env.OCGNULL_DB)
  const shared = /^(1|true|yes|on)$/i.test(env.OCGNULL_DISABLE_CHANNEL_DB ?? "")
  const common = shared || ["latest", "dev", "beta", "next", "prod", "local"].includes(channel)
  const suffix = common ? "" : `-${channel.replace(/[^a-zA-Z0-9._-]/g, "-")}`
  return namedFile(data, suffix, !shared && channel === "local")
}

export function previousPreviewDatabase(data: string) {
  return namedFile(data, "-next")
}
