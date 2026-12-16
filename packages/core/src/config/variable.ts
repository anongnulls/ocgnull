export * as ConfigVariable from "./variable.js"

import { readWorkspaceFile } from "../environment/secure-path.js"
import nodeFs from "node:fs"
import path from "path"
import { Effect } from "effect"
import { type ParseError, parse } from "jsonc-parser"
import { FSUtil } from "@opencode/util/fs-util"
import { storageRoot } from "@opencode/util/global-roots"
import { isAmbientAuthAllowed } from "@opencode/util/isolation"

type ParseSource =
  | {
      type: "path"
      path: string
    }
  | {
      type: "virtual"
      source: string
      dir: string
    }

type SubstituteInput = ParseSource & {
  text: string
  workspace?: string
  env?: Record<string, string | undefined>
  /** When true, `{file:...}` may resolve paths outside `configDir` and `OCGNULL_HOME`. Defaults to false. */
  allowExternalFiles?: boolean
  /** Collects the resolved path of every {file:path} the text reads. */
  references?: Set<string>
}

const tryRealPath = (target: string): string | undefined => {
  try {
    return nodeFs.realpathSync(path.resolve(target))
  } catch {
    return undefined
  }
}

const isWithinDir = (target: string, root: string): boolean => {
  const realRoot = tryRealPath(root)
  const realTarget = tryRealPath(target)
  if (!realRoot || !realTarget) return false
  if (realTarget === realRoot) return true
  const prefix = realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep
  return realTarget.startsWith(prefix)
}

const replaceEnv = (text: string, env: Record<string, string | undefined> | undefined, escape: boolean) =>
  text.replace(/\{env:([^}]+)\}/g, (_, name: string) => {
    const ambient = isAmbientAuthAllowed() ? process.env[name] : undefined
    const value = (env?.[name] ?? ambient) || ""
    return escape ? JSON.stringify(value).slice(1, -1) : value
  })

/** Apply {env:VAR} substitutions to JSON/JSONC config text, escaping only when raw values break JSON. */
export function substituteEnv(text: string, env?: Record<string, string | undefined>): string {
  if (!text.includes("{env:")) return text
  const raw = replaceEnv(text, env, false)
  const errors: ParseError[] = []
  parse(raw, errors, { allowTrailingComma: true })
  if (!errors.length) return raw
  return replaceEnv(text, env, true)
}

/** Apply {env:VAR} and {file:path} substitutions to config text. */
export const substitute = Effect.fn("ConfigVariable.substitute")(function* (input: SubstituteInput) {
  if (input.workspace) {
    // The host's ambient credentials and profile are never project variables.
    return yield* substituteFiles(input, input.text.replace(/\{env:[^}]+\}/g, ""))
  }
  if (!input.text.includes("{file:")) return substituteEnv(input.text, input.env)
  // Escape only when raw values break the JSON (e.g. Windows paths), so configs that parse today keep their meaning.
  const raw = yield* substituteFiles(input, replaceEnv(input.text, input.env, false))
  const errors: ParseError[] = []
  if (input.text.includes("{env:")) parse(raw, errors, { allowTrailingComma: true })
  if (!errors.length) return raw
  return yield* substituteFiles(input, replaceEnv(input.text, input.env, true))
})

const substituteFiles = Effect.fnUntraced(function* (input: SubstituteInput, text: string) {
  const fs = yield* FSUtil.Service
  const configDir = input.type === "path" ? path.dirname(input.path) : input.dir
  const configSource = input.type === "path" ? input.path : input.source
  const forkRoot = storageRoot()
  const allowExternal = input.allowExternalFiles === true || isAmbientAuthAllowed()
  let out = ""
  let cursor = 0

  for (const match of text.matchAll(/\{file:[^}]+\}/g)) {
    const token = match[0]
    const index = match.index
    out += text.slice(cursor, index)

    const lineStart = text.lastIndexOf("\n", index - 1) + 1
    const prefix = text.slice(lineStart, index).trimStart()
    if (prefix.startsWith("//")) {
      out += token
      cursor = index + token.length
      continue
    }

    const filePath = token.slice("{file:".length, -1)
    // Expand `~/` strictly inside OCGNULL_HOME (never host os.homedir()).
    const expandedPath = filePath.startsWith("~/") ? path.join(forkRoot, filePath.slice(2)) : filePath
    const resolvedPath = path.resolve(configDir, expandedPath)
    const workspace = input.workspace
    if (workspace) {
      const content = yield* Effect.tryPromise(() => readWorkspaceFile(workspace, resolvedPath)).pipe(
        Effect.orElseSucceed(() => undefined),
      )
      if (content !== undefined) {
        input.references?.add(resolvedPath)
        out += JSON.stringify(content.trim()).slice(1, -1)
      }
      cursor = index + token.length
      continue
    }
    let readPath = resolvedPath
    if (!allowExternal) {
      const realTarget = tryRealPath(resolvedPath)
      if (!realTarget || (!isWithinDir(realTarget, configDir) && !isWithinDir(realTarget, forkRoot))) {
        yield* Effect.logWarning("blocked config file reference outside config directory and OCGNULL_HOME", {
          source: configSource,
          reference: token,
          path: resolvedPath,
        })
        cursor = index + token.length
        continue
      }
      readPath = realTarget
    }
    input.references?.add(resolvedPath)
    // Like a missing {env:VAR}, a missing or unreadable file substitutes empty so one stale secret
    // reference cannot take down every Location that loads this config.
    const fileContent = yield* fs.readFileString(readPath).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("config file reference is missing or unreadable", {
          source: configSource,
          reference: token,
          path: resolvedPath,
          cause,
        }).pipe(Effect.as("")),
      ),
    )

    out += JSON.stringify(fileContent.trim()).slice(1, -1)
    cursor = index + token.length
  }

  return out + text.slice(cursor)
})
