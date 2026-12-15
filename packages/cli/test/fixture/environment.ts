import os from "node:os"
import path from "node:path"

// Each isolated home gets its own XDG_CACHE_HOME, where Bun would otherwise keep its transpiler cache,
// so every spawned CLI process would transpile the source from scratch. Share one cache instead.
export const transpilerCache = path.join(os.tmpdir(), "ocgnull-test-transpiler-cache")

export function isolatedEnv(root: string, overrides: Record<string, string | undefined> = {}) {
  return {
    ...process.env,
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: transpilerCache,
    HOME: root,
    USERPROFILE: root,
    OCGNULL_HOME: root,
    OCGNULL_CONFIG: undefined,
    OCGNULL_CONFIG_DIR: undefined,
    OCGNULL_CLI_CONFIG_CONTENT: undefined,
    OCGNULL_CONFIG_CONTENT: "{}",
    OCGNULL_DB: path.join(root, "data", "ocgnull.db"),
    OPENCODE_CLI_CONFIG_CONTENT: undefined,
    OPENCODE_CONFIG_CONTENT: undefined,
    OPENCODE_CONFIG_DIR: undefined,
    OPENCODE_DB: undefined,
    OCGNULL_DISABLE_FILEWATCHER: "true",
    OCGNULL_DISABLE_MODELS_FETCH: "true",
    OCGNULL_TEST_HOME: root,
    XDG_CACHE_HOME: path.join(root, "cache"),
    XDG_CONFIG_HOME: path.join(root, "xdg-config"),
    XDG_DATA_HOME: path.join(root, "data"),
    XDG_STATE_HOME: path.join(root, "state"),
    ...overrides,
  }
}
