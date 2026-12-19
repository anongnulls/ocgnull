/** @jsxImportSource @opentui/solid */
import { EOL } from "node:os"
import path from "node:path"
import { mkdir, writeFile } from "node:fs/promises"
import type { SessionInfo, SessionMessageInfo } from "@opencode/client"
import { withTimestampedFallback } from "@opencode/util/session-title-fallback"
import { useClipboard } from "../context/clipboard"
import { useClient } from "../context/client"
import { useConfig } from "../config"
import { useTuiPaths } from "../context/runtime"
import { useDialog } from "../ui/dialog"
import { DialogExportOptions } from "../ui/dialog-export-options"
import { DialogExportResult } from "../ui/dialog-export-result"
import { useToast } from "../ui/toast"
import { toolDisplayContent } from "../util/tool-display"
import { errorMessage } from "../util/error"
import { resolveMiniSettings } from "./runtime.boot"
import type { InlineSetup } from "./types"

export function formatSessionTranscript(
  session: SessionInfo,
  messages: SessionMessageInfo[],
  thinking: boolean,
  tools = true,
) {
  const body = messages.flatMap((message) => {
    if (message.type === "user") return [`## User\n\n${message.text}`]
    if (message.type === "shell")
      return [`## Shell\n\n\`\`\`\n$ ${message.command}\n${message.output?.output ?? ""}\n\`\`\``]
    if (message.type !== "assistant") return []
    const content = message.content.flatMap((item) => {
      if (item.type === "text") return [item.text]
      if (item.type === "reasoning") return thinking ? [`_Thinking:_\n\n${item.text}`] : []
      if (!tools) return []
      const input = typeof item.state.input === "string" ? item.state.input : JSON.stringify(item.state.input, null, 2)
      const output =
        item.state.status === "error"
          ? item.state.error.message
          : item.state.status === "streaming"
            ? ""
            : toolDisplayContent(item.state)
                .flatMap((entry) => (entry.type === "text" ? [entry.text] : [entry.name ?? entry.uri]))
                .join("\n")
      return [`**Tool: ${item.name}**\n\n**Input:**\n\`\`\`json\n${input}\n\`\`\`\n\n${output}`]
    })
    if (content.length === 0) return []
    return [`## Assistant\n\n${content.join("\n\n")}`]
  })
  return `# ${withTimestampedFallback(session)}\n\n**Session ID:** ${session.id}\n**Created:** ${new Date(session.time.created).toLocaleString()}\n**Updated:** ${new Date(session.time.updated).toLocaleString()}\n\n---\n\n${body.join("\n\n---\n\n")}\n`
}

export function InlineExport(props: { sessionID: string; setup: InlineSetup }) {
  const dialog = useDialog()
  const client = useClient()
  const clipboard = useClipboard()
  const toast = useToast()
  const paths = useTuiPaths()
  const config = useConfig()

  const run = async (options: {
    action: "copy" | "export"
    format: "markdown" | "json"
    location?: "project" | "temp"
    thinking: boolean
    tools: boolean
    sanitize: boolean
  }) => {
    try {
      const transcript = await client.api.experimental.session.export({
        sessionID: props.sessionID,
        sanitize: options.format === "json" ? options.sanitize : undefined,
      })
      const content =
        options.format === "markdown"
          ? formatSessionTranscript(transcript.info, transcript.messages, options.thinking, options.tools)
          : JSON.stringify(transcript, null, 2) + EOL
      if (options.action === "copy") {
        await clipboard.write(content)
        dialog.clear()
        toast.show({ message: "Copied to clipboard", variant: "success" })
        return
      }
      const directory = options.location === "temp" ? (props.setup.paths.tmp ?? paths.state) : paths.cwd
      const filepath = path.join(
        directory,
        `session-${crypto.randomUUID()}.${options.format === "markdown" ? "md" : "json"}`,
      )
      await mkdir(path.dirname(filepath), { recursive: true, mode: 0o700 })
      await writeFile(filepath, content, { flag: "wx", mode: 0o600 })
      dialog.replace(() => <DialogExportResult path={filepath} />)
    } catch (cause) {
      toast.show({ message: "Failed to export session: " + errorMessage(cause), variant: "error" })
    }
  }

  return (
    <DialogExportOptions
      defaultThinking={resolveMiniSettings(config.data).thinking === "show"}
      onConfirm={(options) => void run(options)}
      onCancel={() => dialog.clear()}
    />
  )
}
