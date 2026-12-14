// Old scripts, plugins and permissions may name these built-ins. Resolve aliases at lookup only,
// keeping them out of tool definitions and search results. Leave other plugin namespaces alone.
const aliases = new Map<string, string>()
const previous = new Map<string, string>()
for (const path of [
  "models",
  "session.rename",
  "session.move",
  "session.interrupt",
  "session.search",
  "session.read",
  "worktree_create",
  "worktree_list",
  "worktree_remove",
  "artifact_create",
  "artifact_read",
  "artifact_update",
  "artifact_delete",
  "list_mcp_events",
  "list_mcp_resources",
  "read_mcp_resource",
]) {
  const name = `local.${path}`
  const old = `opencode.${path}`
  aliases.set(old, name)
  aliases.set(old.replaceAll(".", "_"), name.replaceAll(".", "_"))
  previous.set(name.replaceAll(".", "_"), old.replaceAll(".", "_"))
}

export const resolveToolName = (name: string) => aliases.get(name) ?? name
export const previousToolID = (id: string) => previous.get(id)
