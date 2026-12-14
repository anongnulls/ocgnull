import { useTerminalDimensions } from "../util/terminal-dimensions"
import type { FormAnswer, IntegrationOauthConnectOutput, IntegrationOAuthMethod } from "@opencode/client"
import * as Open from "@opencode/util/open"
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js"
import { useNewDesigns } from "../config"
import { useClient } from "../context/client"
import { useClipboard } from "../context/clipboard"
import { useData } from "../context/data"
import { Keymap } from "../context/keymap"
import { useLocal } from "../context/local"
import { useLocation } from "../context/location"
import { useTheme } from "../context/theme"
import { DialogButtons, DialogFooter, DialogHeader, DialogLayout, useDialog } from "../ui/dialog"
import { Link } from "../ui/link"
import { useToast } from "../ui/toast"
import { errorMessage } from "../util/error"
import { credentialConnections } from "./dialog-integration"
import { DialogModel } from "./dialog-model"

const ACTIONS = ["don't show again", "dismiss", "continue"] as const
type Action = (typeof ACTIONS)[number]
type IntegrationAttempt = IntegrationOauthConnectOutput["data"]
const OAUTH_CODE = /[A-Z0-9]{4}-[A-Z0-9]{4,5}/

let inflightConnect: Promise<void> = Promise.resolve()
function trackConnect(task: Promise<void>) {
  const next = task.catch(() => undefined)
  inflightConnect = inflightConnect.then(() => next)
}

export function waitForGoUpsellConnect() {
  return inflightConnect
}

function useDeviceMethod() {
  const data = useData()
  const currentLocation = useLocation()
  const location = currentLocation.ref ?? data.location.default()
  const catalog = () => data.location.integration.list(location)
  const integration = () => catalog()?.find((item) => item.id === "opencode")
  const method = createMemo(() =>
    integration()?.methods.find((item): item is IntegrationOAuthMethod => item.type === "oauth" && item.id === "device"),
  )
  return { location, method, pending: () => catalog() === undefined }
}

export function DialogGoUpsell(props: {
  reset?: string
  canContinue?: () => boolean
  onSubscribe: () => void
  onDontShowAgain: () => void
}) {
  const dialog = useDialog()
  const dimensions = useTerminalDimensions()
  const theme = useTheme().surface("dialog")
  const device = useDeviceMethod()
  const connect = () => device.pending() || Boolean(device.method())
  const narrow = () => dimensions().width < 52
  const short = () => dimensions().height < 16
  const [selected, setSelected] = createSignal<Action>("continue")
  const buttons = createMemo(() =>
    ACTIONS.map((action) => ({
      label: action === "continue" ? (connect() ? "connect & retry" : "switch model") : action,
      run: () => run(action),
    })),
  )

  createEffect(() => {
    dialog.setCentered(short())
    dialog.setFit(true)
    dialog.setTight(short())
  })

  const run = (action: Action) => {
    if (action === "continue") {
      if (!connect()) {
        dialog.replace(() => <DialogModel />)
        return
      }
      dialog.replace(() => <DialogGoUpsellConnect canContinue={props.canContinue} onSubscribed={props.onSubscribe} />)
      return
    }
    if (action === "don't show again") props.onDontShowAgain()
    dialog.clear()
  }
  const step = (by: number) =>
    setSelected((value) => ACTIONS[(ACTIONS.indexOf(value) + by + ACTIONS.length) % ACTIONS.length]!)

  Keymap.createLayer(() => ({
    mode: "modal",
    commands: [
      { bind: "return", title: "Confirm dialog option", group: "Dialog", run: () => run(selected()) },
      { bind: "left", title: "Previous dialog option", group: "Dialog", run: () => step(-1) },
      { bind: "up", title: "Previous dialog option", group: "Dialog", run: () => step(-1) },
      { bind: "shift+tab", title: "Previous dialog option", group: "Dialog", run: () => step(-1) },
      { bind: "right", title: "Next dialog option", group: "Dialog", run: () => step(1) },
      { bind: "down", title: "Next dialog option", group: "Dialog", run: () => step(1) },
      { bind: "tab", title: "Next dialog option", group: "Dialog", run: () => step(1) },
    ],
  }))

  const bodyMaxHeight = () => {
    const inset = short() ? 0 : Math.floor(dimensions().height / 4) + 4
    // Stacked buttons are separate children of DialogLayout and each pair has a gap.
    const actionRows = narrow() ? ACTIONS.length + (short() ? 0 : ACTIONS.length - 1) : 1
    return Math.max(2, dimensions().height - inset - actionRows - 1)
  }

  return (
    <DialogLayout
      header={<DialogHeader title="Free limit reached" />}
      buttons={
        <Show
          when={narrow()}
          fallback={
            <DialogButtons
              buttons={buttons()}
              active={ACTIONS.indexOf(selected())}
              onActive={(index) => setSelected(ACTIONS[index]!)}
            />
          }
        >
          <For each={buttons()}>
            {(button, index) => (
              <DialogButtons
                buttons={[button]}
                active={selected() === ACTIONS[index()] ? 0 : -1}
                onActive={() => setSelected(ACTIONS[index()]!)}
              />
            )}
          </For>
        </Show>
      }
    >
      <scrollbox maxHeight={bodyMaxHeight()}>
        <text fg={theme.text.muted} wrapMode="word">
          You've used today's free messages.{props.reset ? ` Resets at ${props.reset}.` : ""}
        </text>
        <text fg={theme.text.muted} wrapMode="word">
          {connect()
            ? "Connect your account to retry this prompt if your plan includes a model."
            : "Choose another model to continue with your saved prompt."}
        </text>
      </scrollbox>
    </DialogLayout>
  )
}

function DialogGoUpsellConnect(props: { canContinue?: () => boolean; onSubscribed: () => void }) {
  const data = useData()
  const { location, method, pending } = useDeviceMethod()
  const dialog = useDialog()
  const client = useClient()
  const toast = useToast()
  const clipboard = useClipboard()
  const local = useLocal()
  const newDesigns = useNewDesigns()
  const theme = useTheme().surface("dialog")
  const [attempt, setAttempt] = createSignal<IntegrationAttempt>()
  let started = false
  let settled = false
  let closed = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let pendingAttemptID: string | undefined

  const valid = () => {
    const current = data.location.integration.list(location)?.find((item) => item.id === "opencode")
    const active = current ? credentialConnections(current)[0] : undefined
    return Boolean(active && !active.status)
  }

  const finish = () => {
    if (props.canContinue && !props.canContinue()) {
      dialog.clear()
      return
    }
    const goModel = (data.location.model.list(location) ?? []).find(
      (item) => item.providerID === "opencode-go" && item.status !== "deprecated",
    )
    if (goModel) {
      local.model.set({ providerID: goModel.providerID, modelID: goModel.id }, { recent: true })
      dialog.clear()
      props.onSubscribed()
      return
    }
    dialog.replace(() => <DialogModel />)
  }

  const sync = async (announce: boolean) => {
    data.location.integration.invalidate(location)
    data.location.model.invalidate(location)
    data.location.provider.invalidate(location)
    try {
      await Promise.all([
        data.location.integration.sync(location),
        data.location.model.sync(location),
        data.location.provider.sync(location),
      ])
    } catch (cause) {
      if (closed || dialog.stack.length === 0) return false
      toast.show({ variant: "error", message: errorMessage(cause) })
      dialog.clear()
      return false
    }
    if (closed || dialog.stack.length === 0) return false
    if (!valid()) return null
    if (announce) {
      toast.show({ variant: "success", message: "Provider connected" })
    }
    finish()
    return true
  }

  const poll = (current: IntegrationAttempt) => {
    trackConnect(
      (async () => {
        try {
          const result = await client.api.integration.oauth.status({
            integrationID: "opencode",
            attemptID: current.attemptID,
            location: { directory: location.directory },
          })
          if (closed) return
          const status = result.data
          if (status.status === "pending") {
            timer = setTimeout(() => poll(current), 500)
            return
          }
          settled = true
          if (status.status === "complete") {
            const ok = await sync(true)
            if (ok === null && !closed) dialog.clear()
            return
          }
          toast.show({
            variant: "error",
            message: status.status === "failed" ? status.message : "Authorization expired",
          })
          dialog.clear()
        } catch (cause) {
          if (closed) return
          settled = true
          toast.show({ variant: "error", message: errorMessage(cause) })
          dialog.clear()
        }
      })(),
    )
  }

  const startOAuth = (oauthMethod: IntegrationOAuthMethod) => {
    const answer: FormAnswer = {}
    for (const field of oauthMethod.form ?? []) {
      if (field.type !== "external" && field.default !== undefined) {
        answer[field.key] = field.default
      }
    }
    trackConnect(
      (async () => {
        try {
          const base = {
            integrationID: "opencode",
            location: { directory: location.directory },
            methodID: oauthMethod.id,
          }
          const result = await client.api.integration.oauth.connect(
            Object.keys(answer).length > 0 ? { ...base, answer } : base,
          )
          if (closed) {
            void client.api.integration.oauth.cancel({
              integrationID: "opencode",
              attemptID: result.data.attemptID,
              location: { directory: location.directory },
            })
            return
          }
          pendingAttemptID = result.data.attemptID
          setAttempt(result.data)
          poll(result.data)
        } catch (cause) {
          if (closed) return
          toast.show({ variant: "error", message: errorMessage(cause) })
          dialog.clear()
        }
      })(),
    )
  }

  createEffect(() => {
    if (started || closed || pending()) return
    started = true
    const oauthMethod = method()
    if (!oauthMethod) {
      dialog.replace(() => <DialogModel />)
      return
    }
    if (valid()) {
      trackConnect(
        (async () => {
          const ok = await sync(false)
          if (ok === null && !closed) startOAuth(oauthMethod)
        })(),
      )
      return
    }
    startOAuth(oauthMethod)
  })

  onCleanup(() => {
    closed = true
    if (timer) clearTimeout(timer)
    if (settled || !pendingAttemptID) return
    void client.api.integration.oauth.cancel({
      integrationID: "opencode",
      attemptID: pendingAttemptID,
      location: { directory: location.directory },
    })
  })

  const open = () => {
    const current = attempt()
    if (!current) return
    Open.openUrl(current.url).catch(() =>
      toast.show({
        message: "Could not open the browser. Copy the URL and continue manually.",
        variant: "error",
      }),
    )
  }

  const copy = () => {
    const current = attempt()
    if (!current) return
    const value = current.instructions.match(OAUTH_CODE)?.[0] ?? current.url
    clipboard
      .write(value)
      .then(() => toast.show({ message: "Copied to clipboard", variant: "info" }))
      .catch(toast.error)
  }

  Keymap.createLayer(() => ({
    mode: "modal",
    enabled: () => Boolean(attempt()),
    commands: [
      { bind: newDesigns() ? "return" : "o", title: "Open authorization URL", group: "Dialog", run: open },
      { bind: "c", title: "Copy authorization details", group: "Dialog", run: copy },
    ],
  }))

  return (
    <DialogLayout
      header={<DialogHeader title="Connect an integration" />}
      footer={{
        actions: {
          primary: attempt()
            ? [
                {
                  title: attempt()?.instructions.match(OAUTH_CODE) ? "copy code" : "copy link",
                  key: "c",
                  onTrigger: copy,
                },
                { title: "open link", key: "enter", onTrigger: open },
              ]
            : [],
        },
      }}
      legacyFooter={
        <DialogFooter
          actions={{
            secondary: attempt()
              ? [
                  { title: "open", key: "o" },
                  { title: "copy", key: "c" },
                ]
              : [],
          }}
        />
      }
    >
      <box gap={1}>
        <Show when={attempt()}>
          {(current) => (
            <box gap={1}>
              <Link href={current().url} fg={theme.markdown.link} />
              <Show when={current().instructions}>
                {(instructions) => <text fg={theme.text.muted}>{instructions()}</text>}
              </Show>
            </box>
          )}
        </Show>
        <text fg={theme.text.muted}>{attempt() ? "Waiting for authorization…" : "Starting authorization…"}</text>
      </box>
    </DialogLayout>
  )
}
