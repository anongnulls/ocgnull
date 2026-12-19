/** @jsxImportSource @opentui/solid */
// Inline host for the split-footer TUI.
//
// The direct mode transcript owns terminal scrollback and the prompt footer. This module mounts the
// shared TUI data/client/theme providers inside that footer so the existing dialogs and panels render
// at native footer height: no alternate screen, no scrollback mutation, and no duplicate copies of
// session, auth, model, usage, MCP, settings, or worktree UIs.
//
// Existing footer unit tests render RunFooterView without inline services; in that case RunFooter
// keeps its original minimal provider tree and none of this code mounts.
import { ErrorBoundary, createEffect, createMemo, createSignal, on, onCleanup, untrack, type Accessor, type JSX } from "solid-js"
import { TextAttributes, type CliRenderer } from "@opentui/core"
import { useRenderer } from "@opentui/solid"
import path from "node:path"
import { ConfigProvider, useConfig } from "../config"
import { ArgsProvider } from "../context/args"
import { AttentionProvider, useAttention } from "../context/attention"
import { ClipboardProvider, useClipboard, type ClipboardService } from "../context/clipboard"
import { ClientProvider, useClient } from "../context/client"
import { DataProvider, useData } from "../context/data"
import { EditorContextProvider } from "../context/editor"
import { ExitProvider } from "../context/exit"
import { Keymap } from "../context/keymap"
import { LocationProvider, useLocation } from "../context/location"
import { LogProvider } from "../context/log"
import { PermissionProvider } from "../context/permission"
import { PromptRefProvider } from "../context/prompt"
import { RouteProvider, useRoute, type Route } from "../context/route"
import {
  TuiAppProvider,
  TuiLifecycleProvider,
  TuiPathsProvider,
  TuiStartupProvider,
  TuiTerminalEnvironmentProvider,
  useTuiPaths,
} from "../context/runtime"
import { SessionTabsContext, useSessionTabs } from "../context/session-tabs"
import { SessionTerminalsProvider } from "../context/session-terminals"
import { StorageProvider } from "../context/storage"
import { ThemeProvider, createThemeSource, useTheme, useThemes } from "../context/theme"
import { LocalProvider, useLocal } from "../context/local"
import { FrecencyProvider } from "../prompt/frecency"
import { PromptHistoryProvider } from "../prompt/history"
import { PromptStashProvider } from "../prompt/stash"
import { Toast, ToastProvider, useToast } from "../ui/toast"
import { DialogProvider, useDialog } from "../ui/dialog"
import { DialogPrompt } from "../ui/dialog-prompt"
import { DialogHelp } from "../ui/dialog-help"
import { DialogSessionList } from "../component/dialog-session-list"
import { DialogModel, openAfterSignIn } from "../component/dialog-model"
import { DialogAgent } from "../component/dialog-agent"
import { DialogVariant } from "../component/dialog-variant"
import { DialogIntegration } from "../component/dialog-integration"
import { DialogUsage } from "../component/usage"
import { DialogMcp } from "../component/dialog-mcp"
import { DialogThemeList } from "../component/dialog-theme-list"
import { DialogSkill } from "../component/dialog-skill"
import { DialogSessionRename } from "../component/dialog-session-rename"
import { DialogStatus } from "../component/dialog-status"
import { DialogDebug } from "../component/dialog-debug"
import { DialogPair } from "../component/dialog-pair"
import { DialogHighlights } from "../component/dialog-highlights"
import { DialogExperiments } from "../component/dialog-experiments"
import { DialogStash } from "../component/dialog-stash"
import { DialogFork } from "../routes/session/dialog-fork"
import { DialogTimeline } from "../routes/session/dialog-timeline"
import { DialogMessage } from "../routes/session/dialog-message"
import { usePromptMove } from "../component/prompt/move"
import { createTuiClipboard } from "../clipboard"
import { errorMessage } from "../util/error"
import { InlineExport, formatSessionTranscript } from "./inline-export"
import { InlineDiffSurface } from "./inline-diff"
import {
  InlineGoalSurface,
  InlineOpenSurface,
  InlinePluginsSurface,
  InlineScriptsSurface,
  InlineShellsSurface,
  InlineSidebarSurface,
  InlineStatsSurface,
  InlineSubagentsSurface,
  InlineTerminalListSurface,
  InlineTerminalSurface,
  type InlineNavigation,
} from "./inline-surfaces"
import { InlineFindSurface, InlineHistorySurface } from "./inline-history"
import { InlineSettingsSurface } from "./inline-settings"
import { usePromptRestore } from "../prompt/restore"
import { usePromptStash } from "../prompt/stash"
import { resolveMiniSettings } from "./runtime.boot"
import { verbosityChange } from "./verbosity"
import { INLINE_COMMANDS } from "./commands"
import type { PromptInfo } from "../prompt/history"
import { newSessionLocation } from "../config/new-session-location"
import { ClientMcp } from "../context/client-mcp"
import { createGoal } from "../feature-plugins/prompt/goal"
import type { Plugin } from "@opencode/plugin/tui"
import type {
  InlineConfigService,
  InlineController,
  InlineRoute,
  InlineSelection,
  InlineSetup,
  InlineToast,
  RunPrompt,
  RunPromptPart,
} from "./types"

export type InlineProviderProps = {
  setup: InlineSetup
  renderer: CliRenderer
  clipboard?: ClipboardService
  children: JSX.Element
  onController?: (controller: InlineController | undefined) => void
  targetRoute?: Accessor<InlineRoute | undefined>
  targetSelection?: Accessor<InlineSelection | undefined>
  getPrompt?: () => RunPrompt | undefined
  replacePrompt?: (prompt: RunPrompt) => void
}

function routeKey(route: InlineRoute): string {
  if (route.type === "session") return `session:${route.sessionID}`
  return `home:${route.location?.directory ?? ""}:${route.location?.workspaceID ?? ""}`
}

function routeFromContext(route: Route): InlineRoute | undefined {
  if (route.type === "session") return { type: "session", sessionID: route.sessionID }
  if (route.type === "home") return { type: "home", location: route.location }
  return undefined
}

function selectionKey(selection: InlineSelection | undefined): string {
  return JSON.stringify([
    selection?.agent ?? "",
    selection?.model?.providerID ?? "",
    selection?.model?.modelID ?? "",
    selection?.variant ?? "",
  ])
}

function promptInfoToRunPrompt(info: PromptInfo): import("./types").RunPrompt {
  return {
    text: info.text,
    parts: [
      ...(info.files ?? []).map((file) => ({
        type: "file" as const,
        url: file.uri,
        filename: file.name,
        description: file.description,
        ...(file.mention
          ? {
              source: {
                type: "file",
                path: file.name ?? file.uri,
                text: {
                  start: file.mention.start,
                  end: file.mention.end,
                  value: file.mention.text,
                },
              },
            }
          : {}),
      })),
      ...(info.agents ?? []).map((agent) => ({
        type: "agent" as const,
        name: agent.name,
        ...(agent.mention
          ? {
              source: {
                start: agent.mention.start,
                end: agent.mention.end,
                value: agent.mention.text,
              },
            }
          : {}),
      })),
      ...(info.skills ?? []).map((skill) => ({
        type: "skill" as const,
        id: String(skill.id),
        ...(skill.mention
          ? {
              source: {
                start: skill.mention.start,
                end: skill.mention.end,
                value: skill.mention.text,
              },
            }
          : {}),
      })),
    ],
    ...(info.mode === "shell" ? { mode: "shell" as const } : {}),
  }
}

function runPromptToPromptInfo(prompt: RunPrompt): PromptInfo {
  const files: NonNullable<PromptInfo["files"]> = []
  const agents: NonNullable<PromptInfo["agents"]> = []
  const skills: NonNullable<PromptInfo["skills"]> = []
  for (const part of prompt.parts as RunPromptPart[]) {
    if (part.type === "file") {
      files.push({
        uri: part.url,
        ...(part.filename ? { name: part.filename } : {}),
        ...(part.description ? { description: part.description } : {}),
        ...(part.source?.text
          ? { mention: { start: part.source.text.start, end: part.source.text.end, text: part.source.text.value } }
          : {}),
      })
    } else if (part.type === "agent") {
      agents.push({
        name: part.name,
        ...(part.source
          ? { mention: { start: part.source.start, end: part.source.end, text: part.source.value } }
          : {}),
      })
    } else if (part.type === "skill") {
      skills.push({
        id: part.id as NonNullable<PromptInfo["skills"]>[number]["id"],
        ...(part.source
          ? { mention: { start: part.source.start, end: part.source.end, text: part.source.value } }
          : {}),
      })
    }
  }
  return {
    text: prompt.text,
    files,
    agents,
    skills,
    pasted: [],
    ...(prompt.mode ? { mode: prompt.mode } : {}),
  }
}

function inlineTabsStub() {
  return {
    enabled: () => false,
    tabs: () => [],
    current: () => undefined,
    recentlyClosed: () => [],
    status: () => ({
      unread: undefined,
      promptPulse: 0,
      attention: false as const,
      busy: false,
      renaming: false,
    }),
    select: () => {},
    open: () => {},
    close: () => {},
    reopen: () => {},
    newTab: () => false,
    add: () => {},
    move: () => {},
    cycle: () => {},
    cycleUnread: () => {},
    selectIndex: () => {},
    scrollAnchor: () => undefined,
    setScrollAnchor: () => {},
    groupExpanded: () => undefined,
    setGroupExpanded: () => {},
  } as unknown as ReturnType<typeof useSessionTabs>
}

function InlineError(props: { error: unknown }) {
  return (
    <box width="100%" height="100%" alignItems="center" justifyContent="center">
      <text fg="#ff5555" wrapMode="word">
        Inline interface error: {errorMessage(props.error)}
      </text>
    </box>
  )
}

function InlineWorkspaceMove(props: { sessionID?: string }) {
  const move = usePromptMove({
    projectID: () => undefined,
    sessionID: () => props.sessionID,
  })
  createEffect(() => {
    void move.open()
  })
  return null
}

function InlineBtwAnswer(props: { question: string }) {
  const client = useClient()
  const toast = useToast()
  const theme = useTheme()
  const themes = useThemes()
  const route = useRoute()
  const [answer, setAnswer] = createSignal<string>()
  const [pending, setPending] = createSignal(true)

  createEffect(() => {
    const id = route.data.type === "session" ? route.data.sessionID : undefined
    if (!id) {
      toast.show({ message: "Open a session first", variant: "warning" })
      return
    }
    const instructions =
      "The user is asking a quick side question about the conversation so far. Answer directly and concisely in markdown from what you already know. Do not call any tools and do not take any actions."
    void client.api.session
      .generate({ sessionID: id, prompt: [instructions, props.question].join("\n\n") })
      .then((result) => setAnswer(result.text.trim()))
      .catch((error: unknown) => {
        toast.error(error)
        setAnswer("")
      })
      .finally(() => setPending(false))
  })

  return (
    <box flexDirection="column" width="100%" height="100%" paddingLeft={2} paddingRight={2} gap={1}>
      <box flexDirection="row" gap={2} flexShrink={0}>
        <text fg={theme.text.base} attributes={TextAttributes.BOLD}>
          /btw
        </text>
        <text fg={theme.text.muted} wrapMode="none">
          {props.question.replace(/\s+/g, " ")}
        </text>
      </box>
      {pending() ? (
        <text fg={theme.text.muted}>Thinking…</text>
      ) : (
        <scrollbox focused flexGrow={1} horizontalScrollbarOptions={{ visible: false }} verticalScrollbarOptions={{ visible: true }}>
          <markdown
            content={answer()}
            syntaxStyle={themes.currentSyntax()}
            conceal={true}
            fg={theme.markdown.text}
            bg={theme.background.base}
            tableOptions={{ style: "grid", cellPaddingX: 1, borderColor: theme.border.base }}
          />
        </scrollbox>
      )}
    </box>
  )
}

export function RunInlineRoot(props: InlineProviderProps) {
  const renderer = props.renderer
  const setup = props.setup
  const ownedClipboard = props.clipboard ? undefined : createTuiClipboard(renderer)
  const clipboard = props.clipboard ?? ownedClipboard!
  onCleanup(() => {
    if (ownedClipboard) void ownedClipboard.dispose().catch(() => {})
  })
  const tabs = inlineTabsStub()
  const themeSource = createMemo(() => createThemeSource(setup.paths.config))
  const configService = createMemo<InlineConfigService | undefined>(() => setup.configService)

  return (
    <LogProvider log={() => {}}>
      <ExitProvider exit={() => {}}>
        <TuiAppProvider value={setup.app}>
          <TuiPathsProvider value={setup.paths}>
            <TuiLifecycleProvider
              value={{
                add() {
                  return () => {}
                },
              }}
            >
              <TuiTerminalEnvironmentProvider
                value={{
                  platform: process.platform,
                  variables: setup.environment?.variables,
                  localServer: setup.server.local ?? setup.environment?.localServer,
                }}
              >
                <TuiStartupProvider value={{ skipInitialLoading: true }}>
                  <StorageProvider>
                    <ArgsProvider auto={setup.auto}>
                      <ConfigProvider
                        config={setup.config}
                        service={configService()}
                        options={{
                          terminalSuspend: process.platform !== "win32",
                          environment: setup.environment?.variables,
                        }}
                      >
                        <ClipboardProvider value={clipboard}>
                          <ToastProvider>
                            <RouteProvider>
                              <ClientProvider
                                api={setup.sdk}
                                url={setup.server.url}
                                headers={setup.server.headers}
                                service={
                                  setup.server.service
                                    ? {
                                        reconnect: setup.server.service.reconnect,
                                        restart: setup.server.service.restart ?? (async () => {}),
                                      }
                                    : undefined
                                }
                              >
                                <PermissionProvider>
                                  <DataProvider directory={setup.directory}>
                                    <LocationProvider>
                                      <SessionTabsContext.Provider value={tabs}>
                                        <SessionTerminalsProvider>
                                          <ThemeProvider
                                            mode={renderer.themeMode ?? "dark"}
                                            source={themeSource()}
                                            inline
                                          >
                                            <ErrorBoundary
                                              fallback={(error: unknown) => <InlineError error={error} />}
                                            >
                                              <LocalProvider>
                                                <PromptStashProvider>
                                                  <FrecencyProvider>
                                                    <PromptHistoryProvider>
                                                      <PromptRefProvider>
                                                        <EditorContextProvider>
                                                          <AttentionProvider>
                                                            <DialogProvider>
                                                              <InlineBridge
                                                                setup={setup}
                                                                targetRoute={props.targetRoute}
                                                                targetSelection={props.targetSelection}
                                                                onController={props.onController}
                                                                getPrompt={props.getPrompt}
                                                                replacePrompt={props.replacePrompt}
                                                              />
                                                              <ClientMcp />
                                                              {props.children}
                                                              <Toast />
                                                            </DialogProvider>
                                                          </AttentionProvider>
                                                        </EditorContextProvider>
                                                      </PromptRefProvider>
                                                    </PromptHistoryProvider>
                                                  </FrecencyProvider>
                                                </PromptStashProvider>
                                              </LocalProvider>
                                            </ErrorBoundary>
                                          </ThemeProvider>
                                        </SessionTerminalsProvider>
                                      </SessionTabsContext.Provider>
                                    </LocationProvider>
                                  </DataProvider>
                                </PermissionProvider>
                              </ClientProvider>
                            </RouteProvider>
                          </ToastProvider>
                        </ClipboardProvider>
                      </ConfigProvider>
                    </ArgsProvider>
                  </StorageProvider>
                </TuiStartupProvider>
              </TuiTerminalEnvironmentProvider>
            </TuiLifecycleProvider>
          </TuiPathsProvider>
        </TuiAppProvider>
      </ExitProvider>
    </LogProvider>
  )
}

function registerInlineNotifications(input: {
  data: ReturnType<typeof useData>
  attention: ReturnType<typeof useAttention>
  toast: ReturnType<typeof useToast>
  route: ReturnType<typeof useRoute>
}) {
  const { data, attention, toast, route } = input
  const activeID = () =>
    route.data.type === "session" && route.data.sessionID !== "dummy" ? route.data.sessionID : undefined
  const inActive = (sessionID: string) => {
    const id = activeID()
    if (!id) return false
    return data.session.root(sessionID) === data.session.root(id)
  }
  const notify = (
    sessionID: string | undefined,
    message: string,
    sound: "default" | "question" | "permission" | "error" | "done" | "subagent_done",
    title?: string,
  ) => {
    if (!sessionID || !inActive(sessionID)) return
    const session = data.session.get(sessionID)
    const isSubagent = session?.parentID !== undefined
    void attention.notify({
      title: title ?? session?.title,
      message,
      notification: isSubagent ? false : { when: "blurred" },
      sound: { name: sound, when: "always" },
    })
  }
  const hasRunningChild = (sessionID: string) =>
    data.session
      .family(sessionID)
      .some(
        (child) =>
          child !== sessionID &&
          data.session.get(child)?.parentID === sessionID &&
          data.session.status(child) === "running",
      )
  const errored = new Set<string>()
  const terminal = new Set<string>()
  const forms = new Set<string>()
  const permissions = new Set<string>()
  const started = (sessionID: string) => {
    errored.delete(sessionID)
    terminal.delete(sessionID)
  }
  const ended = (sessionID: string) => {
    if (terminal.has(sessionID)) return
    terminal.add(sessionID)
    if (errored.has(sessionID)) {
      errored.delete(sessionID)
      return
    }
    const session = data.session.get(sessionID)
    notify(sessionID, "Session done", session?.parentID ? "subagent_done" : "done")
  }
  const dispose = [
    data.on("form.created", (event) => {
      if (forms.has(event.data.form.id)) return
      forms.add(event.data.form.id)
      notify(event.data.form.sessionID, "Input needs response", "question", event.data.form.title)
    }),
    data.on("form.replied", (event) => forms.delete(event.data.id)),
    data.on("form.cancelled", (event) => forms.delete(event.data.id)),
    data.on("permission.asked", (event) => {
      if (permissions.has(event.data.id)) return
      permissions.add(event.data.id)
      notify(event.data.sessionID, "Permission needs input", "permission")
    }),
    data.on("permission.replied", (event) => permissions.delete(event.data.requestID)),
    data.on("session.execution.started", (event) => started(event.data.sessionID)),
    data.on("session.execution.succeeded", (event) => {
      const session = data.session.get(event.data.sessionID)
      if (!session?.parentID && hasRunningChild(event.data.sessionID)) return
      ended(event.data.sessionID)
    }),
    data.on("session.execution.interrupted", (event) => ended(event.data.sessionID)),
    data.on("session.execution.failed", (event) => {
      const sessionID = event.data.sessionID
      if (terminal.has(sessionID)) return
      if (errored.has(sessionID)) {
        ended(sessionID)
        return
      }
      errored.add(sessionID)
      if (!["provider.free-limit", "provider.go-limit", "provider.go-access"].includes(event.data.error.type)) {
        notify(sessionID, event.data.error.message, "error")
        if (inActive(sessionID)) {
          toast.show({
            title: "Session failed",
            message: event.data.error.message,
            variant: "error",
          })
        }
      }
      ended(sessionID)
    }),
  ]
  return () => dispose.reverse().forEach((cleanup) => cleanup())
}

function InlineBridge(props: {
  setup: InlineSetup
  targetRoute?: Accessor<InlineRoute | undefined>
  targetSelection?: Accessor<InlineSelection | undefined>
  onController?: (controller: InlineController | undefined) => void
  getPrompt?: () => RunPrompt | undefined
  replacePrompt?: (prompt: RunPrompt) => void
}) {
  const setup = props.setup
  const dialog = useDialog()
  const route = useRoute()
  const data = useData()
  const local = useLocal()
  const location = useLocation()
  const client = useClient()
  const configState = useConfig()
  const toast = useToast()
  const attention = useAttention()
  const clipboard = useClipboard()
  const themes = useThemes()
  const restorePrompt = usePromptRestore()
  const promptStash = usePromptStash()
  const keymap = Keymap.use()
  const paths = useTuiPaths()
  const renderer = useRenderer()
  onCleanup(registerInlineNotifications({ data, attention, toast, route }))

  const activeDirectory = () => {
    const id = route.data.type === "session" && route.data.sessionID !== "dummy" ? route.data.sessionID : undefined
    return (
      (id ? data.session.get(id)?.location.directory : undefined) ??
      location.ref?.directory ??
      data.location.default().directory
    )
  }
  const matchesDirectory = (directory: string | undefined) =>
    directory === undefined || directory === activeDirectory()

  let executeControlCommand: (name: string) => Promise<boolean> = async () => false
  onCleanup(
    client.event.on("tui.command.execute", (evt) => {
      if (!matchesDirectory(evt.location?.directory)) return
      const name = evt.data.command
      void executeControlCommand(name).then((handled) => {
        if (handled) return
        try {
          keymap.dispatch(name)
        } catch (error) {
          toast.show({ title: "Command unavailable", message: errorMessage(error), variant: "warning" })
        }
      })
    }),
  )
  onCleanup(
    client.event.on("tui.toast.show", (evt) => {
      if (!matchesDirectory(evt.location?.directory)) return
      toast.show({
        title: evt.data.title,
        message: evt.data.message,
        variant: evt.data.variant,
        duration: evt.data.duration,
      })
    }),
  )
  onCleanup(
    client.event.on("tui.session.select", (evt) => {
      if (!matchesDirectory(evt.location?.directory)) return
      void route.navigate({ type: "session", sessionID: evt.data.sessionID })
    }),
  )
  onCleanup(
    client.event.on("tui.prompt.append", (evt) => {
      if (!matchesDirectory(evt.location?.directory)) return
      setup.onPromptInsert?.({ text: evt.data.text, append: true })
    }),
  )
  onCleanup(
    client.event.on("session.deleted", (evt) => {
      if (route.data.type !== "session" || route.data.sessionID !== evt.data.sessionID) return
      const title = data.session.get(evt.data.sessionID)?.title
      void route.navigate({ type: "home" })
      toast.show({
        variant: "info",
        message: title ? `Session "${title}" was deleted` : "The current session was deleted",
      })
    }),
  )

  const goalContext = { client: client.api, data } as unknown as Plugin.Context
  const goal = createGoal(goalContext, () => {
    const id = route.data.type === "session" ? route.data.sessionID : undefined
    return id && id !== "dummy" ? id : undefined
  })
  createEffect(() => {
    const current = goal()
    setup.onGoalStatus?.(
      current
        ? current.status === "paused"
          ? "goal paused"
          : current.status === "complete"
            ? "goal met"
            : "goal"
        : undefined,
    )
  })

  let reportedRouteKey = routeKey(
    routeFromContext(route.data) ?? { type: "home", location: undefined },
  )

  createEffect(() => {
    const target = props.targetRoute?.()
    if (!target) return
    if (routeKey(routeFromContext(route.data) ?? { type: "home" }) === routeKey(target)) return
    route.navigate(
      target.type === "session"
        ? { type: "session", sessionID: target.sessionID }
        : { type: "home", location: target.location },
    )
  })

  createEffect(() => {
    const next = routeFromContext(route.data)
    if (!next) return
    const key = routeKey(next)
    const target = untrack(() => props.targetRoute?.())
    if (target && key === routeKey(target)) {
      reportedRouteKey = key
      return
    }
    if (key === reportedRouteKey) return
    reportedRouteKey = key
    void setup.onNavigate(next)
  })

  // Selection sync. Local owns the model/agent/variant preference store; runtime owns the stream's
  // selected model. Bridge whichever side changed, ignoring echoes from our own update.
  let applyingSelection = false
  let lastSelectionKey = selectionKey(props.targetSelection?.())
  createEffect(() => {
    const localModel = local.model.current()
    const variant = local.model.variant.selected()
    const agent = local.agent.current()?.id
    const current: InlineSelection = {
      agent,
      model: localModel ? { providerID: localModel.providerID, modelID: localModel.modelID } : undefined,
      variant,
    }
    if (applyingSelection) return
    const key = selectionKey(current)
    if (key === lastSelectionKey) return
    lastSelectionKey = key
    setup.onSelection(current)
  })
  createEffect(() => {
    const target = props.targetSelection?.()
    if (!target) return
    const key = selectionKey(target)
    if (key === lastSelectionKey) return
    const model = local.model.current()
    const current: InlineSelection = {
      agent: local.agent.current()?.id,
      model: model ? { providerID: model.providerID, modelID: model.modelID } : undefined,
      variant: local.model.variant.selected(),
    }
    if (selectionKey(current) === key) {
      lastSelectionKey = key
      return
    }
    applyingSelection = true
    try {
      const agents = local.agent.list()
      if (target.agent && agents.some((item) => item.id === target.agent) && current.agent !== target.agent) {
        local.agent.set(target.agent)
      }
      if (target.model && local.model.available(target.model)) {
        const selected = local.model.current()
        if (
          !selected ||
          selected.providerID !== target.model.providerID ||
          selected.modelID !== target.model.modelID
        ) {
          local.model.set(target.model)
        }
      }
      if (target.variant !== undefined && local.model.variant.list().includes(target.variant)) {
        local.model.variant.set(target.variant)
      }
      lastSelectionKey = key
    } finally {
      queueMicrotask(() => {
        applyingSelection = false
      })
    }
  })

  // Load the location and active session into the TUI data store so dialogs and history share one cache.
  createEffect(() => {
    const status = client.connection.status()
    const id = route.data.type === "session" ? route.data.sessionID : undefined
    if (status !== "connected") return
    void (async () => {
      await Promise.allSettled([data.project.sync(), data.location.sync()])
      if (!id || id === "dummy") return
      const info = await data.session
        .sync(id, { children: true })
        .then(
          () => data.session.get(id),
          () => undefined,
        )
      if (info) location.set(info.location)
      const family = data.session.family(id)
      await Promise.allSettled([
        data.session.message.sync(id),
        data.session.pending.sync(id),
        data.session.permission.sync(id),
        data.session.form.sync(id),
        data.job.sync(data.session.root(id)),
        ...family.flatMap((member) => [
          data.session.permission.sync(member),
          data.session.form.sync(member),
        ]),
      ])
    })()
  })

  // Follow the session's location and title as session info arrives or updates.
  let lastLocationKey = ""
  let lastTitle: string | undefined
  createEffect(() => {
    const id = route.data.type === "session" ? route.data.sessionID : undefined
    if (!id || id === "dummy") return
    const info = data.session.get(id)
    if (!info) return
    const key = info.location.directory
    if (key !== lastLocationKey) {
      lastLocationKey = key
      const ref = untrack(() => location.ref)
      if (ref?.directory !== info.location.directory) {
        location.set(info.location)
      }
    }
    if (info.title !== lastTitle) {
      lastTitle = info.title
      setup.onSessionTitle?.(info.title)
    }
  })

  // Auto-accept active and descendant permissions unless the request explicitly requires confirmation.
  const autoApproved = new Set<string>()
  createEffect(() => {
    if (!setup.auto && configState.data.session.permissions !== "autoaccept") return
    const id = route.data.type === "session" && route.data.sessionID !== "dummy" ? route.data.sessionID : undefined
    if (!id) return
    const ids = [id, ...data.session.family(id)]
    for (const sessionID of ids) {
      for (const request of data.session.permission.list(sessionID) ?? []) {
        if (request.metadata?.required === true || autoApproved.has(request.id)) continue
        autoApproved.add(request.id)
        void data.session.permission
          .reply({ sessionID: request.sessionID, decision: "once", requestID: request.id })
          .catch((error: unknown) => {
            autoApproved.delete(request.id)
            toast.error(error)
          })
      }
    }
  })

  createEffect(
    on(
      () => configState.data,
      (next) => setup.onConfigChange?.(next),
      { defer: true },
    ),
  )

  createEffect(() => {
    setup.onOverlayChange?.(dialog.stack.length > 0)
  })

  let nav: InlineNavigation
  const open = (name: string, surfaceProps?: Record<string, unknown>): boolean => {
    const targetSession = route.data.type === "session" ? route.data.sessionID : undefined
    switch (name) {
      case "sessions":
      case "resume":
      case "continue":
        dialog.replace(() => <DialogSessionList />)
        return true
      case "open":
      case "projects":
      case "project":
        dialog.replace(() => <InlineOpenSurface />, undefined, { size: "large" })
        return true
      case "models":
      case "model":
        dialog.replace(() => <DialogModel />)
        return true
      case "agents":
      case "agent":
        dialog.replace(() => <DialogAgent />)
        return true
      case "variants":
      case "variant":
        if (local.model.variant.list().length === 0) {
          toast.show({
            title: "No variants available",
            message: "The current model does not support any variants.",
            variant: "info",
          })
          return true
        }
        dialog.replace(() => <DialogVariant />)
        return true
      case "connect":
      case "integration":
        dialog.replace(() => (
          <DialogIntegration onConnected={(integrationID) => openAfterSignIn(local, dialog, integrationID)} />
        ))
        return true
      case "usage":
        dialog.replace(() => <DialogUsage />)
        return true
      case "mcps":
        dialog.replace(() => <DialogMcp />)
        return true
      case "settings":
      case "config":
        dialog.replace(() => <InlineSettingsSurface />, undefined, { size: "large" })
        dialog.setFit(true)
        return true
      case "themes":
        dialog.replace(() => <DialogThemeList />)
        return true
      case "skills":
        dialog.replace(() => (
          <DialogSkill
            location={location.ref}
            onSelect={(skill) => {
              setup.onPromptInsert?.({ skill })
            }}
          />
        ))
        return true
      case "rename":
        if (!targetSession) return false
        dialog.replace(() => (
          <DialogSessionRename
            sessionID={targetSession}
            currentTitle={data.session.get(targetSession)?.title}
          />
        ))
        return true
      case "fork":
        if (!targetSession) return false
        dialog.replace(() => <DialogFork sessionID={targetSession} />)
        return true
      case "timeline":
        if (!targetSession) return false
        dialog.replace(() => (
          <DialogTimeline
            sessionID={targetSession}
            onMove={(messageID) => {
              if (!messageID) return
              dialog.replace(() => <DialogMessage messageID={messageID} sessionID={targetSession} />)
            }}
          />
        ))
        return true
      case "stash":
        dialog.replace(() => (
          <DialogStash
            onSelect={(entry) => {
              const restored = promptInfoToRunPrompt(entry.prompt)
              if (props.replacePrompt) props.replacePrompt(restored)
              else setup.onPromptInsert?.({ prompt: restored })
              dialog.clear()
            }}
          />
        ))
        return true
      case "status":
        dialog.replace(() => <DialogStatus />)
        return true
      case "pair":
      case "web":
        dialog.replace(() => <DialogPair />)
        return true
      case "debug":
        dialog.replace(() => <DialogDebug />)
        return true
      case "highlights":
        if (!setup.app.highlights?.length) return false
        dialog.replace(() => <DialogHighlights version={setup.app.version} items={setup.app.highlights ?? []} />)
        return true
      case "experiments":
        dialog.replace(() => <DialogExperiments />)
        return true
      case "help":
        dialog.replace(() => <DialogHelp />)
        return true
      case "worktrees":
      case "workspaces":
        dialog.replace(() => <InlineWorkspaceMove sessionID={targetSession} />, undefined, { size: "large" })
        return true
      case "btw": {
        const question = typeof surfaceProps?.question === "string" ? surfaceProps.question.trim() : ""
        if (question) {
          dialog.replace(() => <InlineBtwAnswer question={question} />, undefined, { size: "large" })
          return true
        }
        dialog.replace(() => (
          <DialogPrompt
            title="/btw"
            placeholder="Ask anything"
            onConfirm={(value) => {
              const next = value.trim()
              if (!next) return dialog.clear()
              dialog.replace(() => <InlineBtwAnswer question={next} />, undefined, { size: "large" })
            }}
            onCancel={() => dialog.clear()}
          />
        ))
        return true
      }
      case "export":
        if (!targetSession) return false
        dialog.replace(() => <InlineExport sessionID={targetSession} setup={setup} />)
        return true
      case "message":
        if (!targetSession || typeof surfaceProps?.messageID !== "string") return false
        dialog.replace(() => (
          <DialogMessage messageID={surfaceProps.messageID as string} sessionID={targetSession} />
        ))
        return true
      case "diff":
      case "diff.open":
        dialog.replace(
          () => <InlineDiffSurface sessionID={targetSession} onClose={() => dialog.clear()} />,
          undefined,
          { size: "full" },
        )
        return true
      case "history": {
        if (!targetSession) {
          toast.show({ message: "Open a session first", variant: "warning" })
          return true
        }
        dialog.replace(
          () => (
            <InlineHistorySurface
              sessionID={targetSession}
              nav={nav}
              onClose={() => dialog.clear()}
            />
          ),
          undefined,
          { size: "full" },
        )
        return true
      }
      case "find": {
        if (!targetSession) return false
        dialog.replace(
          () => (
            <InlineFindSurface
              sessionID={targetSession}
              nav={nav}
              onClose={() => dialog.clear()}
            />
          ),
          undefined,
          { size: "large" },
        )
        dialog.setFit(true)
        return true
      }
      case "stats":
        dialog.replace(() => <InlineStatsSurface onClose={() => dialog.clear()} />, undefined, { size: "full" })
        return true
      case "plugins":
        dialog.replace(
          () => <InlinePluginsSurface location={location.ref} onClose={() => dialog.clear()} />,
          undefined,
          { size: "large" },
        )
        dialog.setFit(true)
        return true
      case "goal":
        if (!targetSession) {
          toast.show({ message: "Open a session first", variant: "warning" })
          return true
        }
        dialog.replace(
          () => <InlineGoalSurface sessionID={targetSession} onClose={() => dialog.clear()} />,
          undefined,
          { size: "medium" },
        )
        dialog.setFit(true)
        return true
      case "sidebar":
        if (!targetSession) {
          toast.show({ message: "Open a session first", variant: "warning" })
          return true
        }
        dialog.replace(
          () => (
            <InlineSidebarSurface
              sessionID={targetSession}
              nav={nav}
              onClose={() => dialog.clear()}
            />
          ),
          undefined,
          { size: "large" },
        )
        dialog.setFit(true)
        return true
      case "terminal":
        if (!targetSession) {
          toast.show({ message: "Open a session first", variant: "warning" })
          return true
        }
        dialog.replace(
          () => (
            <InlineTerminalSurface
              sessionID={targetSession}
              initialPtyID={typeof surfaceProps?.ptyID === "string" ? surfaceProps.ptyID : undefined}
              createNew={surfaceProps?.create === true}
              onClose={() => dialog.clear()}
            />
          ),
          undefined,
          { size: "full" },
        )
        return true
      case "terminal.list":
        if (!targetSession) {
          toast.show({ message: "Open a session first", variant: "warning" })
          return true
        }
        dialog.replace(
          () => (
            <InlineTerminalListSurface
              sessionID={targetSession}
              nav={nav}
              onClose={() => dialog.clear()}
            />
          ),
          undefined,
          { size: "large" },
        )
        dialog.setFit(true)
        return true
      case "shells":
        if (!targetSession) return false
        dialog.replace(
          () => <InlineShellsSurface sessionID={targetSession} onClose={() => dialog.clear()} />,
          undefined,
          { size: "large" },
        )
        dialog.setFit(true)
        return true
      case "scripts":
        if (!targetSession) return false
        dialog.replace(
          () => <InlineScriptsSurface sessionID={targetSession} onClose={() => dialog.clear()} />,
          undefined,
          { size: "large" },
        )
        dialog.setFit(true)
        return true
      case "subagents":
        if (!targetSession) return false
        dialog.replace(
          () => <InlineSubagentsSurface sessionID={targetSession} onClose={() => dialog.clear()} />,
          undefined,
          { size: "large" },
        )
        dialog.setFit(true)
        return true
      default:
        return false
    }
  }

  const command = async (name: string, args: string): Promise<boolean> => {
    const trimmed = name.trim().toLowerCase()
    const argument = args.trim()
    const activeSessionID = () =>
      route.data.type === "session" && route.data.sessionID !== "dummy" ? route.data.sessionID : undefined
    const activeLocation = () => {
      const id = activeSessionID()
      return id ? data.session.get(id)?.location : location.ref
    }
    const insertPrompt = (info: PromptInfo) => {
      setup.onPromptInsert?.({ prompt: promptInfoToRunPrompt(info) })
    }
    const notifyError = (error: unknown, title?: string) => {
      toast.show({ title, message: errorMessage(error), variant: "error" })
    }
    switch (trimmed) {
      case "sessions":
      case "resume":
      case "continue":
      case "session.list":
        return open("sessions")
      case "new":
      case "clear":
      case "session.new":
      case "session.clear": {
        const current = activeLocation()
        const target = newSessionLocation(
          configState.data.session.new_location,
          data.location.default().directory,
          current,
          location.error?.location,
        )
        dialog.clear()
        if (route.data.type === "home") {
          await setup.onNavigate({ type: "home", location: target })
        } else {
          route.navigate({ type: "home", location: target })
        }
        return true
      }
      case "open":
      case "projects":
      case "project":
      case "open.menu":
        return open("open")
      case "model":
      case "models":
      case "model.list":
        return open("models")
      case "model.cycle_recent":
        local.model.cycle(1)
        return true
      case "model.cycle_recent_reverse":
        local.model.cycle(-1)
        return true
      case "model.cycle_favorite":
        local.model.cycleFavorite(1)
        return true
      case "model.cycle_favorite_reverse":
        local.model.cycleFavorite(-1)
        return true
      case "agent":
      case "agents":
      case "agent.list":
        return open("agents")
      case "agent.cycle":
        local.agent.move(1)
        return true
      case "agent.cycle.reverse":
        local.agent.move(-1)
        return true
      case "variant":
      case "variants":
      case "thinking":
      case "effort":
      case "variant.list":
        return open("variants")
      case "variant.cycle":
        local.model.variant.cycle()
        return true
      case "connect":
      case "login":
      case "auth":
      case "provider.connect":
        return open("connect")
      case "usage":
      case "usage.show":
        return open("usage")
      case "mcps":
      case "mcp.list":
        return open("mcps")
      case "settings":
      case "opencode.settings":
        return open("settings")
      case "themes":
      case "theme.switch":
        return open("themes")
      case "theme.switch_mode": {
        const next = themes.mode() === "dark" ? "light" : "dark"
        if (themes.supports(next)) themes.setMode(next)
        return true
      }
      case "theme.mode.lock":
        if (themes.locked()) themes.unlock()
        else themes.lock()
        return true
      case "skills":
      case "prompt.skills":
        return open("skills")
      case "rename":
      case "session.rename": {
        const id = activeSessionID()
        if (!id) return true
        if (argument) {
          try {
            await client.api.session.update({ sessionID: id, title: argument })
            toast.show({ message: "Session renamed", variant: "success" })
          } catch (error) {
            notifyError(error, "Failed to rename session")
          }
          return true
        }
        return open("rename")
      }
      case "fork":
      case "session.fork":
        return open("fork")
      case "timeline":
      case "session.timeline":
        return open("timeline")
      case "export":
      case "session.export":
        return open("export")
      case "stash":
      case "prompt.stash.list":
        return open("stash")
      case "prompt.stash": {
        const prompt = props.getPrompt?.()
        if (!prompt || (!prompt.text.trim() && prompt.parts.length === 0)) {
          toast.show({ message: "Nothing to stash", variant: "info" })
          return true
        }
        try {
          await promptStash.push({ prompt: runPromptToPromptInfo(prompt) })
          if (props.replacePrompt) props.replacePrompt({ text: "", parts: [] })
          else setup.onPromptClear?.()
        } catch (error) {
          notifyError(error, "Failed to stash prompt")
        }
        return true
      }
      case "prompt.stash.pop": {
        const entry = promptStash.pop()
        if (!entry) {
          toast.show({ message: "No stashed prompts", variant: "info" })
          return true
        }
        const restored = promptInfoToRunPrompt(entry.prompt)
        if (props.replacePrompt) props.replacePrompt(restored)
        else setup.onPromptInsert?.({ prompt: restored })
        return true
      }
      case "status":
      case "opencode.status":
        return open("status")
      case "pair":
      case "web":
      case "server.pair":
        return open("pair")
      case "debug":
      case "opencode.debug":
        return open("debug")
      case "highlights":
      case "opencode.highlights":
        return open("highlights")
      case "experiments":
        return open("experiments")
      case "help":
      case "help.show":
        return open("help")
      case "worktrees":
      case "session.move":
        return open("worktrees")
      case "cd":
      case "session.cd": {
        if (!argument) return open("worktrees")
        const id = activeSessionID()
        const base =
          activeLocation()?.directory ?? location.ref?.directory ?? data.location.default().directory
        const expanded =
          argument === "~" ? paths.home : argument.startsWith("~/") ? path.join(paths.home, argument.slice(2)) : argument
        const directory = path.resolve(base, expanded)
        try {
          if (id) {
            await client.api.session.move({ sessionID: id, directory: argument })
            await data.session.sync(id).catch(() => undefined)
            const moved = data.session.get(id)?.location
            if (moved) {
              location.set(moved)
              setup.onSessionLocation?.(moved)
            }
            toast.show({ message: `Changed directory to ${directory}`, variant: "success" })
          } else {
            const next = await client.api.location.get({ location: { directory } })
            const target = { directory: next.directory }
            location.set(target)
            route.navigate({ type: "home", location: target })
          }
        } catch (error) {
          notifyError(error, "Failed to change directory")
        }
        return true
      }
      case "btw":
      case "session.aside":
        return open("btw", { question: argument })
      case "copy":
      case "messages.copy": {
        const id = activeSessionID()
        if (!id) return true
        const messages = data.session.message.list(id)
        const revertID = data.session.get(id)?.revert?.messageID
        const visible = revertID
          ? messages.slice(0, Math.max(0, messages.findIndex((message) => message.id === revertID)))
          : messages
        const last = visible.findLast(
          (message) =>
            message.type === "assistant" ||
            (message.type === "compaction" && message.status === "completed" && message.summary.trim() !== ""),
        )
        const text =
          last?.type === "assistant"
            ? last.content
                .filter((part) => part.type === "text")
                .map((part) => part.text)
                .join("\n")
                .trim()
            : last?.type === "compaction" && last.status === "completed"
              ? last.summary.trim()
              : ""
        if (!text) {
          toast.show({ message: "No assistant messages found", variant: "error" })
          return true
        }
        try {
          await clipboard.write(text)
          toast.show({ message: "Message copied to clipboard!", variant: "success" })
        } catch {
          toast.show({ message: "Failed to copy to clipboard", variant: "error" })
        }
        return true
      }
      case "session.copy.id": {
        const id = activeSessionID()
        if (!id) return true
        try {
          await clipboard.write(id)
          toast.show({ message: "Session ID copied to clipboard!", variant: "success" })
        } catch (error) {
          notifyError(error, "Failed to copy session ID")
        }
        return true
      }
      case "history":
      case "session.history":
        return open("history")
      case "find":
      case "session.find": {
        if (configState.data.experimental?.["session-find"] !== true) {
          toast.show({ message: "Session find is disabled. Enable experimental[\"session-find\"] first.", variant: "warning" })
          return true
        }
        return open("find")
      }
      case "stats":
      case "opencode.stats":
        return open("stats")
      case "plugins":
      case "opencode.plugins":
        return open("plugins")
      case "goal": {
        const id = activeSessionID()
        if (!id) {
          toast.show({ message: "Open a session first", variant: "warning" })
          return true
        }
        if (!argument) return open("goal")
        try {
          await client.api.session.command({ sessionID: id, name: "goal", text: argument })
        } catch (error) {
          notifyError(error, "Failed to update the goal")
        }
        return true
      }
      case "sidebar":
      case "session.sidebar.toggle":
        return open("sidebar")
      case "terminal":
      case "session.terminal":
        return open("terminal", { create: true })
      case "terminal.toggle":
        return open("terminal")
      case "terminal.select":
      case "terminal.list":
        return open("terminal.list")
      case "terminal.close":
        dialog.clear()
        return true
      case "shells":
      case "session.shells":
        return open("shells")
      case "scripts":
      case "session.scripts":
        return open("scripts")
      case "subagents":
      case "session.subagents":
        return open("subagents")
      case "session.child.first":
      case "session.child.next":
      case "session.child.previous": {
        const id = activeSessionID()
        if (!id) return true
        const current = data.session.get(id)
        const parentID = current?.parentID ?? id
        const children = data.session
          .list()
          .filter((session) => session.parentID === parentID)
          .toSorted((a, b) => a.time.created - b.time.created)
        if (children.length === 0) toast.show({ message: "No subagents for this session", variant: "info" })
        else {
          const index = current?.parentID ? children.findIndex((session) => session.id === id) : -1
          const target =
            trimmed === "session.child.previous"
              ? children[index < 0 ? children.length - 1 : (index - 1 + children.length) % children.length]!
              : children[(index + 1) % children.length]!
          route.navigate({ type: "session", sessionID: target.id })
        }
        return true
      }
      case "diff":
      case "diff.open":
        return open("diff")
      case "session.copy": {
        const id = activeSessionID()
        if (!id) return true
        try {
          const transcript = await client.api.experimental.session.export({ sessionID: id })
          const content = formatSessionTranscript(transcript.info, transcript.messages, true)
          await clipboard.write(content)
          toast.show({ message: "Session transcript copied to clipboard!", variant: "success" })
        } catch (error) {
          notifyError(error, "Failed to copy session transcript")
        }
        return true
      }
      case "undo":
      case "session.undo": {
        const id = activeSessionID()
        if (!id) return true
        const messages = data.session.message.list(id)
        const revertID = data.session.get(id)?.revert?.messageID
        const visible = revertID
          ? messages.slice(0, Math.max(0, messages.findIndex((message) => message.id === revertID)))
          : messages
        const message = visible.findLast(
          (item): item is Extract<typeof item, { type: "user" }> => item.type === "user" && item.text.trim().length > 0,
        )
        if (!message) {
          toast.show({ message: "Nothing to undo", variant: "error" })
          return true
        }
        try {
          const restored = await restorePrompt(message)
          const pending = data.session.pending
            .list(id)
            .some((item) => item.type === "user" && item.id === message.id)
          if (pending) {
            await client.api.session.inbox.cancel({ sessionID: id, inboxID: message.id })
            insertPrompt(restored)
            return true
          }
          await client.api.session.interrupt({ sessionID: id })
          await (client.api.experimental.session as { wait?: (input: { sessionID: string }) => Promise<unknown> }).wait?.(
            { sessionID: id },
          )
          await client.api.session.revert.stage({ sessionID: id, messageID: message.id })
          insertPrompt(restored)
          toast.show({ message: "Reverted to previous message", variant: "info" })
        } catch (error) {
          notifyError(error, "Failed to undo")
        }
        return true
      }
      case "redo":
      case "session.redo": {
        const id = activeSessionID()
        if (!id) return true
        try {
          await client.api.session.revert.clear({ sessionID: id })
          await data.session.sync(id).catch(() => undefined)
          await data.session.message.sync(id).catch(() => undefined)
        } catch (error) {
          notifyError(error, "Failed to redo")
        }
        return true
      }
      case "compact":
      case "session.compact": {
        const id = activeSessionID()
        if (!id) return true
        const model = local.model.current()
        void client.api.session
          .compact({
            sessionID: id,
            ...(model
              ? {
                  model: {
                    providerID: model.providerID,
                    id: model.modelID,
                    variant: local.model.variant.current(),
                  },
                }
              : {}),
          })
          .catch((error: unknown) => notifyError(error, "Failed to compact session"))
        return true
      }
      case "background":
      case "session.background": {
        const id = activeSessionID()
        if (!id) return true
        try {
          await (client.api.session as unknown as { background: (input: { sessionID: string }) => Promise<unknown> }).background(
            { sessionID: id },
          )
        } catch (error) {
          notifyError(error, "Failed to background blocking tools")
        }
        return true
      }
      case "interrupt":
      case "session.interrupt": {
        const id = activeSessionID()
        if (!id) return true
        void client.api.session.interrupt({ sessionID: id }).catch(() => undefined)
        return true
      }
      case "reload":
      case "location.reload": {
        dialog.clear()
        toast.show({ variant: "info", message: "Reloading configuration…", duration: 30000 })
        await client.api.location
          .reload()
          .then(() => toast.show({ variant: "success", message: "Configuration reloaded" }))
          .catch(toast.error)
        return true
      }
      case "restart":
      case "service.restart": {
        const restart = client.restart
        if (!restart) {
          toast.show({ message: "Service restart is unavailable for this server", variant: "warning" })
          return true
        }
        dialog.clear()
        toast.show({ variant: "info", message: "Restarting service…", duration: 30000 })
        await restart()
          .then(() => toast.show({ variant: "success", message: "Service restarted" }))
          .catch(toast.error)
        return true
      }
      case "session.toggle.thinking": {
        const current = configState.data.mini?.thinking ?? "show"
        await configState.update((draft) => {
          if (!draft.mini || typeof draft.mini !== "object") draft.mini = {}
          draft.mini.thinking = current === "show" ? "hide" : "show"
        })
        return true
      }
      case "session.toggle.exploration_grouping": {
        const next = (configState.data.mini?.grouping ?? "auto") === "none" ? "auto" : "none"
        await configState.update((draft) => {
          if (!draft.mini || typeof draft.mini !== "object") draft.mini = {}
          draft.mini.grouping = next
        })
        return true
      }
      case "session.verbosity.cycle": {
        const current = resolveMiniSettings(configState.data)
        const change = verbosityChange(current, 1)
        await configState.update((draft) => {
          if (!draft.mini || typeof draft.mini !== "object") draft.mini = {}
          if (change) Object.assign(draft.mini, { [change.key]: change.value })
        })
        return true
      }
      case "app.toggle.animations": {
        await configState.update((draft) => {
          draft.animations = !draft.animations
        })
        return true
      }
      case "terminal.title.toggle": {
        await configState.update((draft) => {
          draft.terminal = { ...draft.terminal, title: draft.terminal?.title === false ? true : false }
        })
        return true
      }
      case "app.toggle.diffwrap": {
        await configState.update((draft) => {
          draft.diffs = { ...draft.diffs, wrap: draft.diffs?.wrap === "word" ? "none" : "word" }
        })
        return true
      }
      case "app.toggle.paste_summary": {
        await configState.update((draft) => {
          draft.prompt = { ...draft.prompt, paste: draft.prompt?.paste === "full" ? "compact" : "full" }
        })
        return true
      }
      case "app.toggle.file_context": {
        await configState.update((draft) => {
          draft.prompt = { ...draft.prompt, editor: !(draft.prompt?.editor ?? true) }
        })
        return true
      }
      default: {
        const slot = /^session\.quick_switch\.([1-9])$/.exec(trimmed)
        if (slot) {
          local.session.quickSwitch(Number(slot[1]))
          return true
        }
        return false
      }
    }
  }

  executeControlCommand = (name) => command(name, "")
  nav = {
    open: (name, props) => open(name, props),
    command: (name, args) => command(name, args),
  }

  const skipInlineCommands = new Set([
    "prompt.clear",
    "session.interrupt",
    "prompt.queue",
    "variant.cycle",
    "command.palette.show",
    "app.clear",
    "session.queued_prompts",
    "session.child.first",
    "prompt.editor",
    "app.exit",
  ])
  Keymap.createLayer(() => ({
    mode: "global",
    enabled: () => dialog.stack.length === 0,
    commands: [
      ...INLINE_COMMANDS.filter((item) => !skipInlineCommands.has(item.id)).map((item) => ({
        id: item.id,
        title: item.description,
        group: "Inline",
        palette: true as const,
        enabled: () => item.id !== "session.find" || configState.data.experimental?.["session-find"] === true,
        run: () => {
          if (item.promptAction === "editor") {
            keymap.dispatch("prompt.editor")
            return
          }
          void command(item.name, "")
        },
      })),
      {
        id: "prompt.stash",
        title: "Stash prompt",
        group: "Prompt",
        palette: true as const,
        enabled: () => Boolean(props.getPrompt?.()?.text.trim()),
        run: () => void command("prompt.stash", ""),
      },
      {
        id: "prompt.stash.pop",
        title: "Stash pop",
        group: "Prompt",
        palette: true as const,
        enabled: () => promptStash.list().length > 0,
        run: () => void command("prompt.stash.pop", ""),
      },
      {
        id: "terminal.suspend",
        title: "Suspend terminal",
        group: "System",
        enabled: () => process.platform !== "win32",
        run: async () => {
          await renderer.suspend()
          process.once("SIGCONT", () => renderer.resume())
          process.kill(0, "SIGTSTP")
        },
      },
    ],
  }))

  const controller: InlineController = {
    open,
    close() {
      dialog.clear()
    },
    command,
    dispatch(id, input) {
      keymap.dispatch(id, input)
    },
    notify(input: InlineToast) {
      toast.show({
        title: input.title,
        message: input.message,
        variant: input.variant ?? "info",
        duration: input.duration,
      })
    },
    async attention(input) {
      await attention.notify({
        title: input.title,
        message: input.message,
        notification: input.notification === false ? false : { when: "blurred" },
        ...(input.sound ? { sound: { name: input.sound, when: "always" } } : {}),
      })
    },
    appendPrompt(prompt) {
      if (prompt.skill) setup.onPromptInsert?.({ skill: prompt.skill })
      else if (prompt.text !== undefined)
        setup.onPromptInsert?.({ text: prompt.text, mode: prompt.mode, append: prompt.append })
    },
    clearPrompt() {
      setup.onPromptClear?.()
    },
    setRoute(next) {
      route.navigate(
        next.type === "session"
          ? { type: "session", sessionID: next.sessionID }
          : { type: "home", location: next.location },
      )
    },
    setSelection(selection) {
      if (selection.agent) local.agent.set(selection.agent)
      if (selection.model && local.model.available(selection.model)) local.model.set(selection.model)
      if (selection.variant !== undefined) local.model.variant.set(selection.variant)
    },
    getConfig() {
      return configState.data
    },
  }

  createEffect(() => {
    props.onController?.(controller)
  })
  onCleanup(() => props.onController?.(undefined))

  return null
}
