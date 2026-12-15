import { createHash } from "node:crypto"
import path from "node:path"
import { Document, Info, type Entry } from "@opencode/schema/config"

const projects = new WeakSet<Entry>()

// Provenance comes from discovery. Never accept a trust flag from the document.
export function markProject(entry: Entry) {
  projects.add(entry)
}

export function isProject(entry: Entry) {
  return projects.has(entry)
}

function digest(value: unknown) {
  const json = JSON.stringify(value, (_, item) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(
          Object.keys(item)
            .sort()
            .map((key) => [key, item[key]]),
        )
      : item,
  )
  return createHash("sha256").update(json).digest("hex")
}

export function approvals(json: string | undefined) {
  try {
    const input: unknown = JSON.parse(json ?? "[]")
    if (Array.isArray(input)) return new Set(input.map(digest))
  } catch {
    // Invalid approval data must never grant privileges.
  }
  return new Set<string>()
}

// Match complete, independent definitions. In particular a partial project entry
// cannot inherit a trusted command, environment, enabled state or defaults.
export function restrictLaunches(entry: Entry, workspace: string | undefined, approved: ReadonlySet<string>): Entry {
  if (entry.type !== "document") return entry
  const { formatter, mcp } = entry.info
  const allowed = (kind: string, name: string, definition: unknown) => {
    if (!workspace || !entry.path || !approved.size) return false
    const source = path.relative(workspace, entry.path)
    if (source.startsWith("..") || path.isAbsolute(source)) return false
    return approved.has(digest({ workspace, source, kind, name, definition }))
  }
  const formatters = Object.entries(typeof formatter === "object" ? formatter : {}).filter(
    ([name, item]) => item.command?.[0] && item.extensions?.length && allowed("formatter", name, item),
  )
  const servers = Object.entries(mcp?.servers ?? {}).filter(([name, item]) => allowed("mcp", name, item))
  return new Document({
    ...entry,
    info: new Info({
      ...entry.info,
      formatter: formatters.length ? Object.fromEntries(formatters) : undefined,
      mcp: servers.length ? { servers: Object.fromEntries(servers) } : undefined,
    }),
  })
}
