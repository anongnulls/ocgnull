import { EOL } from "node:os"
import path from "node:path"
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { Effect } from "effect"
import { applyEdits, modify, parse, type ParseError } from "jsonc-parser"
import type { Host } from "@opencode/plugin/host"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"

export default Runtime.handler(
  Commands.commands.plugin.commands.add,
  Effect.fn("cli.plugin.add")(function* (input) {
    process.stdout.write(
      `ocgnull disables remote plugin registry downloads by design (requested "${input.package}").${EOL}` +
        `Install plugins locally under ~/.ocgnull/config/plugins/ (or set OCGNULL_ALLOW_PROJECT_PLUGINS=1 for explicit repo plugins).${EOL}`,
    )
    process.exitCode = 1
  }),
)

export function configurationTarget(entrypoints: Host.Entrypoints) {
  if (entrypoints.server || entrypoints.gui) return "server" as const
  if (entrypoints.tui) return "tui" as const
}

export async function writePluginConfig(configPath: string, spec: string) {
  const text = await readFile(configPath, "utf8").catch((error) => {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return "{}"
    throw error
  })
  const errors: ParseError[] = []
  const config: unknown = parse(text, errors, { allowTrailingComma: true })
  if (errors.length || typeof config !== "object" || config === null || Array.isArray(config))
    throw new Error(`Invalid global configuration: ${configPath}`)
  const plugins = "plugins" in config ? config.plugins : undefined
  if (plugins !== undefined && !Array.isArray(plugins)) throw new Error(`Invalid plugins configuration: ${configPath}`)
  if (configured(plugins, spec)) return false

  const updated = applyEdits(
    text,
    modify(text, ["plugins"], [...(plugins ?? []), spec], { formattingOptions: { tabSize: 2, insertSpaces: true } }),
  )
  await mkdir(path.dirname(configPath), { recursive: true })
  const temporary = configPath + ".tmp"
  await writeFile(temporary, updated.endsWith("\n") ? updated : updated + "\n", { mode: 0o600 })
  await rename(temporary, configPath)
  return true
}

function configured(plugins: readonly unknown[] | undefined, spec: string) {
  return plugins?.some(
    (entry) =>
      entry === spec || (typeof entry === "object" && entry !== null && "package" in entry && entry.package === spec),
  )
}
