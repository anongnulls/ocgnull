// Canonical inline command catalog shared by slash autocomplete, the command palette,
// keybindings, help, and `tui.command.execute`.
export type InlineCommandInfo = {
  readonly id: string
  readonly name: string
  readonly aliases?: readonly string[]
  readonly description: string
  readonly usage?: string
  /** Default keybinding label for help/palette display; keymap config remains authoritative. */
  readonly bind?: string
  /** Commands that are implemented through the footer prompt rather than the inline controller. */
  readonly promptAction?: "editor"
  /** Commands that remain server commands and are not intercepted locally. */
  readonly server?: boolean
}

export const INLINE_COMMANDS: readonly InlineCommandInfo[] = [
  { id: "session.list", name: "sessions", aliases: ["resume", "continue"], description: "Switch session", bind: "session.list" },
  { id: "session.new", name: "new", description: "Start a new session" },
  { id: "session.clear", name: "clear", description: "Start a fresh session context" },
  { id: "open.menu", name: "open", aliases: ["projects", "project"], description: "Open a session, project, or worktree" },
  { id: "session.rename", name: "rename", usage: "[title]", description: "Rename the active session" },
  { id: "session.fork", name: "fork", description: "Fork the active session" },
  { id: "session.compact", name: "compact", description: "Compact the active session" },
  { id: "session.undo", name: "undo", description: "Undo the previous message" },
  { id: "session.redo", name: "redo", description: "Redo a staged revert" },
  { id: "messages.copy", name: "copy", description: "Copy the last assistant message" },
  { id: "session.export", name: "export", description: "Export or copy the session transcript" },
  { id: "session.background", name: "background", description: "Background blocking tools" },
  { id: "session.cd", name: "cd", usage: "[directory]", description: "Change working directory" },
  { id: "session.move", name: "worktrees", description: "Manage workspaces and worktrees" },
  { id: "prompt.editor", name: "editor", description: "Compose in your external editor", promptAction: "editor" },
  { id: "prompt.skills", name: "skills", description: "Insert a skill" },
  { id: "model.list", name: "models", aliases: ["model"], description: "Switch model" },
  { id: "agent.list", name: "agents", aliases: ["agent"], description: "Switch agent" },
  { id: "variant.list", name: "variants", aliases: ["variant", "thinking", "effort"], description: "Switch model variant" },
  { id: "provider.connect", name: "connect", aliases: ["login", "auth"], description: "Connect an integration" },
  { id: "usage.show", name: "usage", description: "View usage limits" },
  { id: "mcp.list", name: "mcps", description: "Manage MCP servers" },
  { id: "goal", name: "goal", usage: "[objective|pause|resume|clear]", description: "Set or manage the session goal" },
  { id: "opencode.status", name: "status", description: "View MCP status" },
  { id: "session.timeline", name: "timeline", description: "Jump to a message" },
  { id: "session.history", name: "history", description: "Browse session history" },
  { id: "session.find", name: "find", description: "Find in session" },
  { id: "session.shells", name: "shells", description: "View running shells" },
  { id: "session.scripts", name: "scripts", description: "View running scripts" },
  { id: "session.subagents", name: "subagents", description: "View subagents" },
  { id: "session.aside", name: "btw", usage: "[question]", description: "Ask a side question" },
  { id: "diff.open", name: "diff", description: "Open the diff viewer" },
  { id: "opencode.stats", name: "stats", description: "View usage statistics" },
  { id: "opencode.plugins", name: "plugins", description: "View built-in and server plugins" },
  { id: "help.show", name: "help", description: "Show help" },
  { id: "opencode.settings", name: "settings", description: "Open settings" },
  { id: "theme.switch", name: "themes", description: "Switch theme" },
  { id: "server.pair", name: "pair", aliases: ["web"], description: "Pair a device" },
  { id: "location.reload", name: "reload", description: "Reload configuration" },
  { id: "service.restart", name: "restart", description: "Restart the managed service" },
  { id: "opencode.debug", name: "debug", description: "View debug info" },
  { id: "opencode.highlights", name: "highlights", description: "Show release highlights" },
  { id: "session.sidebar.toggle", name: "sidebar", description: "Open the session sidebar" },
  { id: "session.terminal", name: "terminal", description: "Open a terminal overlay" },
  { id: "prompt.stash.list", name: "stash", description: "Open the prompt stash" },
  { id: "app.exit", name: "exit", aliases: ["quit", "q"], description: "Exit ocgnull" },
]

// Forgetting an entry above duplicate; keep one canonical list in the UI.
const unique = new Map<string, InlineCommandInfo>()
for (const item of INLINE_COMMANDS) {
  if (!unique.has(item.name)) unique.set(item.name, item)
}

export const INLINE_SLASH_COMMANDS = [...unique.values()].filter(
  (item) =>
    !["exit", "quit", "q", "new", "compact", "editor", "settings", "models", "model", "agents", "agent", "variants", "variant", "thinking", "effort"].includes(
      item.name,
    ),
)

const BY_NAME = new Map<string, InlineCommandInfo>()
for (const item of unique.values()) {
  for (const name of [item.name, ...(item.aliases ?? [])]) {
    if (!BY_NAME.has(name)) BY_NAME.set(name, item)
  }
}

export function lookupInlineCommand(name: string) {
  return BY_NAME.get(name.trim().toLowerCase())
}

export function lookupInlineCommandByID(id: string) {
  return [...unique.values()].find((item) => item.id === id)
}
