import { createBrowserDraftStore } from "@/runtime/persistence/drafts"
import { basePath } from "./base-path"
import type { Platform } from "./platform"

const SETTINGS_WINDOW_NAME = "opencode-settings"

type ExternalBridge = {
  postMessage: (url: string) => unknown
}

type ExternalBridgeHost = {
  webkit?: {
    messageHandlers?: {
      ocgnullOpenExternal?: ExternalBridge
    }
  }
}

function getExternalBridge(): ExternalBridge | undefined {
  if (typeof window === "undefined") return undefined
  const host = window as Window & ExternalBridgeHost
  const bridge = host.webkit?.messageHandlers?.ocgnullOpenExternal
  return typeof bridge?.postMessage === "function" ? bridge : undefined
}

function parseHttpUrl(value: string): URL | undefined {
  if (!URL.canParse(value)) return undefined
  const url = new URL(value)
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined
  return url
}

export function openExternal(value: string) {
  if (!URL.canParse(value)) return
  const url = new URL(value)

  if (url.protocol === "http:" || url.protocol === "https:") {
    const bridge = getExternalBridge()
    if (bridge) {
      void Promise.try(() => bridge.postMessage(url.href)).catch(() => undefined)
      return
    }
    window.open(url.href, "_blank", "noopener,noreferrer")
    return
  }

  if (url.protocol !== "mailto:") return
  window.open(url.href, "_blank", "noopener,noreferrer")
}

export function openBrowser(value: string): Promise<boolean> {
  const url = parseHttpUrl(value)
  if (!url) return Promise.resolve(false)

  const bridge = getExternalBridge()
  if (bridge) {
    return Promise.try(() => bridge.postMessage(url.href)).then(
      (ok) => ok === true,
      () => false,
    )
  }

  const win = window.open(url.href, "_blank", "noopener,noreferrer")
  return Promise.resolve(win !== null)
}

export function createWebPlatform(version: string) {
  const platform: Platform = {
    platform: "web",
    settingsWindow: typeof window !== "undefined" && window.name === SETTINGS_WINDOW_NAME,
    openSettingsWindow(url) {
      const popup = window.open(url, SETTINGS_WINDOW_NAME, "popup,width=980,height=720")

      if (!popup) return false
      popup.focus()

      return true
    },
    draftStore: createBrowserDraftStore(),
    version,
    openExternal,
    openBrowser,
    restart: async () => window.location.reload(),
    async notify(title, description, onClick) {
      if (!("Notification" in window)) return

      const permission =
        Notification.permission === "default"
          ? await Notification.requestPermission().catch(() => "denied")
          : Notification.permission

      if (permission !== "granted") return

      if (document.visibilityState === "visible" && document.hasFocus()) return

      const notification = new Notification(title, {
        body: description ?? "",
        icon: undefined,
      })

      notification.onclick = () => {
        window.focus()
        onClick?.()
        notification.close()
      }
    },
  }

  return {
    platform,
    currentServerUrl: getCurrentServerUrl(),
  }
}

function getCurrentServerUrl() {
  if (import.meta.env.VITE_OPENCODE_SERVER_MODE === "none") return undefined

  if (import.meta.env.DEV) {
    const loopback =
      location.hostname === "localhost" || location.hostname === "[::1]" || location.hostname.startsWith("127.")

    const host = import.meta.env.VITE_OPENCODE_SERVER_HOST ?? (loopback ? location.hostname : "localhost")

    return `http://${host}:${import.meta.env.VITE_OPENCODE_SERVER_PORT ?? "4096"}`
  }

  // A build under a base path reaches the server through the same prefix.
  return location.origin + basePath
}
