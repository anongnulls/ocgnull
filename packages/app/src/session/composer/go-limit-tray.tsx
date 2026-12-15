import { createEffect, createMemo, createSignal, on, onCleanup, Show, untrack } from "solid-js"
import type { SessionMessageInfo, SessionStepFailed } from "@opencode/client/promise"
import { GoRefusal } from "@opencode/schema/go-refusal"
import { Button } from "@opencode/ui/button"
import { useDialog } from "@opencode/ui/context/dialog"
import { Icon } from "@opencode/ui/icon"
import { IconButton } from "@opencode/ui/icon-button"
import { useLanguage } from "@/runtime/i18n/language"
import { useWorkspaceLocation } from "@/workspaces/location"
import type { ModelSelection } from "@/providers/models/selection"
import { connectAfterLimit, formatLimitReset } from "../usage-exceeded-dialogs"
import { Grow } from "./spring-height"

type Limit = {
  title: string
  reset?: string
}

type StepFailure = Pick<SessionStepFailed, "created" | "data">

// Which refusals the tray and the prompt restore already handled, for the whole app rather than one session view, so
// leaving a session and coming back while its refusal is still fresh doesn't offer it again.
const handled = { tray: new Set<string>(), recall: new Set<string>() }

/** Claims `failure` for `use`, once per session and failed step: false when it was already handled. */
export function claimFailure(use: keyof typeof handled, failure: StepFailure) {
  // A retry can fail the same step again, so when it failed is part of the step's failure.
  const key = `${failure.data.sessionID}:${failure.data.assistantMessageID}:${failure.created}`

  if (handled[use].has(key)) return false
  handled[use].add(key)

  return true
}

/**
 * The failure that ended the session's last step, read from its history while it is fresh. A new session's first
 * prompt can be refused before the session view listens for it, while the draft is still becoming the session.
 */
export function recentFailure(
  sessionID: string | undefined,
  messages: ReadonlyArray<SessionMessageInfo>,
): StepFailure | undefined {
  // The run's end marker follows the refused step.
  const last = messages.findLast((item) => item.type !== "idle")

  if (!sessionID || last?.type !== "assistant" || !last.error || last.time.completed === undefined) return

  if (Date.now() - last.time.completed > 60_000) return

  return { created: last.time.completed, data: { sessionID, assistantMessageID: last.id, error: last.error } }
}

const windowKeys = {
  "5 hour": "session.goLimit.window.fiveHour",
  weekly: "session.goLimit.window.weekly",
  monthly: "session.goLimit.window.monthly",
} as const

// Old histories can include product names, payment links and renewal instructions.
// Display the structured reason and reset time, and offer the local recovery actions.
export function limitNotice(
  language: Pick<ReturnType<typeof useLanguage>, "locale" | "t">,
  event: StepFailure,
): Limit | undefined {
  const { error } = event.data
  if (error.type === "provider.go-active") return { title: language.t("session.freeLimit.title") }

  if (error.type !== "provider.go-limit" && error.type !== "provider.go-access" && error.status !== 402) return
  const refusal = GoRefusal.decode(error.response?.body)

  if (error.type === "provider.go-limit") {
    const name = refusal?.limitName
    const window = name === "5 hour" || name === "weekly" || name === "monthly" ? windowKeys[name] : undefined

    return {
      title: window
        ? language.t("session.goLimit.titleWindow", { name: language.t(window) })
        : language.t("session.goLimit.title"),
      reset: formatLimitReset(language.locale(), event.created, error.retryAfterMs),
    }
  }

  if (error.status === 402) {
    if (!refusal?.source || !(refusal.workspace || refusal.action || refusal.secondary)) return

    return { title: language.t("session.goBalance.title") }
  }

  if (refusal?.reason === "ended") return { title: language.t("session.goAccess.ended") }
  if (refusal?.reason === "lapsed") return { title: language.t("session.goAccess.lapsed") }
  if (refusal?.reason !== "paused") return
  if (refusal.resumesAt === undefined) return { title: language.t("session.goAccess.pausedUndated") }

  return {
    title: language.t("session.goAccess.paused", {
      date: new Intl.DateTimeFormat(language.locale(), { month: "short", day: "numeric" }).format(refusal.resumesAt),
    }),
  }
}

export function SessionGoLimitTray(props: {
  sessionID: string | undefined
  messages: () => ReadonlyArray<SessionMessageInfo>
  selection: () => ModelSelection | undefined
}) {
  const language = useLanguage()
  const dialog = useDialog()
  const location = useWorkspaceLocation()
  const [limit, setLimit] = createSignal<Limit>()

  const model = createMemo(() => {
    const current = props.selection()?.current()

    return current && `${current.provider.id}:${current.id}`
  })

  // Switching models dismisses the tray; the session's model loading after a refusal it shows from history does not.
  createEffect(
    on(
      model,
      (next, previous) => {
        if (previous !== undefined && next !== previous) setLimit(undefined)
      },
      { defer: true },
    ),
  )

  const show = (event: StepFailure) => {
    if (!props.sessionID || event.data.sessionID !== props.sessionID || !claimFailure("tray", event)) return

    const notice = limitNotice(language, event)

    if (notice) setLimit(notice)
  }

  onCleanup(location().event.on("session.step.failed", show))

  // A refusal that arrived before the tray listened for this session still shows once the session's history has it.
  createEffect(() => {
    const failure = recentFailure(props.sessionID, props.messages())

    if (failure) untrack(() => show(failure))
  })

  // The next step means the user found a way to keep going, so the tray has done its job.
  onCleanup(
    location().event.on("session.step.started", (event) => {
      if (event.data.sessionID === props.sessionID) setLimit(undefined)
    }),
  )

  const hasAlternative = () => {
    const selection = props.selection()
    const active = selection?.current()

    return selection?.list().some((item) => item.provider.id !== active?.provider.id || item.id !== active?.id)
  }

  const chooseModel = async () => {
    const { DialogSelectModel } = await import("@/providers/models/select-dialog")

    void dialog.show(() => <DialogSelectModel model={props.selection()} />)
  }

  const connect = () =>
    void connectAfterLimit({ dialog, directory: location().directory, selection: props.selection() })

  return (
    <Grow when={limit()} fade class="relative z-0">
      {(current) => (
        <div
          data-component="session-go-limit-tray"
          role="status"
          class="relative z-0 -mb-3 flex flex-wrap items-center gap-2.5 gap-y-1 rounded-xl bg-v2-background-bg-base ps-3 pe-1.5 pt-1.5 pb-[18px]"
        >
          <div
            data-slot="session-go-limit-message"
            class="min-w-[min(100%,18rem)] flex-1 text-[13px] font-[440] leading-[var(--line-height-compact)] text-v2-text-text-muted [font-variant-numeric:tabular-nums]"
          >
            <span class="font-[530] text-v2-text-text-base">{current.title}</span>
            <Show when={current.reset}>{(time) => <> {language.t("session.goLimit.reset", { time: time() })}</>}</Show>
          </div>
          <div class="ms-auto flex max-w-full flex-wrap items-center justify-end gap-1">
            <Button
              data-action="session-go-limit-connect"
              type="button"
              size="small"
              variant={hasAlternative() ? "ghost-faint" : "contrast"}
              class="![font-weight:530]"
              onClick={connect}
            >
              {language.t("session.freeLimit.connect")}
            </Button>
            <Show when={hasAlternative()}>
              <Button
                data-action="session-go-limit-switch"
                type="button"
                size="small"
                variant="contrast"
                class="![font-weight:530]"
                onClick={() => void chooseModel()}
              >
                {language.t("usage.action.switch")}
              </Button>
            </Show>
            <IconButton
              data-action="session-go-limit-dismiss"
              type="button"
              size="small"
              variant="ghost-muted"
              icon={<Icon name="close" />}
              aria-label={language.t("common.dismiss")}
              onClick={() => setLimit(undefined)}
            />
          </div>
        </div>
      )}
    </Grow>
  )
}
