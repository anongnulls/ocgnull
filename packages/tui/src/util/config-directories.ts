import path from "node:path"

export function configDirectories(config: string, cwd: string) {
  // Limit project discovery to the active directory, even in a nested checkout.
  return [...new Set([config, path.join(path.resolve(cwd), ".ocgnull")])]
}

export function isMissingPath(error: unknown) {
  if (!error || typeof error !== "object") return false
  const code = "code" in error ? error.code : undefined
  return code === "ENOENT" || code === "ENOTDIR"
}
