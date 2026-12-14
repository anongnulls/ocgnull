import os from "os"
import path from "path"

// workerd has no home directory or XDG base dirs and only tmp is writable, so
// every global path roots under one directory there. Nothing durable lives in
// these: on workerd the database is on Durable Object storage.
export function resolveHome(): string {
  return os.homedir()
}

export function storageRoot(): string {
  return path.join(os.tmpdir(), "ocgnull")
}

export function resolveConfigDir(fallback: string): string
export function resolveConfigDir(fallback?: undefined): string | undefined
export function resolveConfigDir(fallback?: string): string | undefined {
  return fallback
}

export function roots(app: string) {
  const effectiveApp = app === "opencode" ? "ocgnull" : app
  const root = path.join(os.tmpdir(), effectiveApp)
  return {
    data: path.join(root, "data"),
    cache: path.join(root, "cache"),
    config: path.join(root, "config"),
    state: path.join(root, "state"),
    tmp: path.join(root, "tmp"),
    run: path.join(root, "run"),
  }
}
