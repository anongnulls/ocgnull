import os from "os"
import path from "path"
import { containsDirectory } from "./path.js"

// The shell home is still needed for an explicitly supplied ~/path. All
// application storage, including temporary files, uses one separate root.
export function resolveHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.OCGNULL_HOME ? path.resolve(env.OCGNULL_HOME) : os.homedir()
}

export function storageRoot(env: NodeJS.ProcessEnv = process.env): string {
  const home = resolveHome(env)
  return env.OCGNULL_HOME ? home : path.join(home, ".ocgnull")
}

export function resolveConfigDir(fallback: string, env?: NodeJS.ProcessEnv): string
export function resolveConfigDir(fallback?: undefined, env?: NodeJS.ProcessEnv): string | undefined
export function resolveConfigDir(fallback?: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const base = storageRoot(env)
  if (env.OCGNULL_CONFIG_DIR) {
    const config = path.resolve(base, env.OCGNULL_CONFIG_DIR)
    if (containsDirectory(base, config)) return config
  }
  return env.OCGNULL_HOME ? path.join(base, "config") : fallback
}

export function roots(_app: string) {
  const base = storageRoot(process.env)
  return {
    data: path.join(base, "data"),
    cache: path.join(base, "cache"),
    config: resolveConfigDir(path.join(base, "config")),
    state: path.join(base, "state"),
    tmp: path.join(base, "tmp"),
    run: path.join(base, "run"),
  }
}
