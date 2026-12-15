export * as ClaudeSDK from "./sdk.js"

import fs from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"

type ClaudeAgentSdkModule = typeof import("#claude-agent-sdk")

function resolveEntryFromPackageDir(pkgDir: string): string | undefined {
  if (!fs.existsSync(pkgDir)) return undefined
  let resolvedPkgDir: string
  try {
    resolvedPkgDir = fs.realpathSync(pkgDir)
  } catch {
    return undefined
  }
  const pkgJsonPath = path.join(resolvedPkgDir, "package.json")
  let relEntry: string | undefined
  if (fs.existsSync(pkgJsonPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8")) as {
        main?: unknown
        exports?: unknown
      }
      const rootExport =
        pkg.exports && typeof pkg.exports === "object" && !Array.isArray(pkg.exports)
          ? (pkg.exports as Record<string, unknown>)["."]
          : undefined
      if (typeof rootExport === "string") {
        relEntry = rootExport
      } else if (rootExport && typeof rootExport === "object" && !Array.isArray(rootExport)) {
        const expObj = rootExport as Record<string, unknown>
        if (typeof expObj.default === "string") relEntry = expObj.default
        else if (typeof expObj.import === "string") relEntry = expObj.import
      }
      if (!relEntry && typeof pkg.main === "string") {
        relEntry = pkg.main
      }
    } catch {
      // Fall back to default entrypoint below.
    }
  }
  for (const candidateRel of [relEntry, "sdk.mjs"].filter((v): v is string => Boolean(v))) {
    const candidate = path.resolve(resolvedPkgDir, candidateRel)
    if (
      (candidate === resolvedPkgDir || candidate.startsWith(resolvedPkgDir + path.sep)) &&
      fs.existsSync(candidate) &&
      fs.statSync(candidate).isFile()
    ) {
      return candidate
    }
  }
  return undefined
}

export function resolveBundledSdkEntry(execPath: string = process.execPath): string | undefined {
  const execPaths = new Set<string>([execPath])
  try {
    execPaths.add(fs.realpathSync(execPath))
  } catch {
    // Ignore when execPath cannot be resolved on disk.
  }

  const candidateDirs: string[] = []
  for (const ep of execPaths) {
    const execDir = path.dirname(ep)
    // macOS .app Contents/Helpers/ocgnull -> Contents/Helpers/node_modules/@anthropic-ai/claude-agent-sdk
    candidateDirs.push(path.resolve(execDir, "node_modules", "@anthropic-ai", "claude-agent-sdk"))
    // Standalone dist/cli-<os>-<arch>/bin/ocgnull -> dist/cli-<os>-<arch>/node_modules/@anthropic-ai/claude-agent-sdk
    candidateDirs.push(path.resolve(execDir, "..", "node_modules", "@anthropic-ai", "claude-agent-sdk"))
    // Fallback two levels up relative to execPath (e.g. bin/ -> parent -> node_modules)
    candidateDirs.push(path.resolve(execDir, "..", "..", "node_modules", "@anthropic-ai", "claude-agent-sdk"))
    // macOS .app Contents/Resources/node_modules/@anthropic-ai/claude-agent-sdk
    candidateDirs.push(path.resolve(execDir, "..", "Resources", "node_modules", "@anthropic-ai", "claude-agent-sdk"))
  }

  for (const pkgDir of candidateDirs) {
    const entry = resolveEntryFromPackageDir(pkgDir)
    if (entry) return entry
  }
  return undefined
}

const importSdk = async (): Promise<ClaudeAgentSdkModule> => {
  try {
    return await import("#claude-agent-sdk")
  } catch (primaryError) {
    const entry = resolveBundledSdkEntry()
    if (!entry) throw primaryError
    return (await import(pathToFileURL(entry).href)) as ClaudeAgentSdkModule
  }
}

// Loaded on first use, so ocgnull starts without loading the SDK.
let sdk: Promise<ClaudeAgentSdkModule> | undefined

export function load() {
  // SDK diagnostics use the parent process's profile, independently of the child environment.
  if (process.env.DEBUG_CLAUDE_AGENT_SDK) {
    throw new Error("Unset DEBUG_CLAUDE_AGENT_SDK before using Claude Agent.")
  }
  sdk ??= importSdk().catch((cause) => {
    // Let the next request try again, for example after the SDK is installed.
    sdk = undefined
    throw new Error("Claude Agent SDK isn't installed. Install @anthropic-ai/claude-agent-sdk to use Claude Agent.", {
      cause,
    })
  })
  return sdk
}
