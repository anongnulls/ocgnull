import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { createWebPlatform } from "@/runtime/platform/web"
import { runOpenBrowserEffect } from "./controller"
import {
  selectProviderConnectView,
  startProviderConnect,
  transitionProviderConnect,
  type ProviderAuthorization,
  type ProviderConnectEvent,
  type ProviderConnectMethod,
} from "./machine"

type WebKitWindow = Window & {
  webkit?: {
    messageHandlers?: {
      ocgnullOpenExternal?: {
        postMessage: (url: string) => unknown
      }
    }
  }
}

const originalIndexedDB = Object.getOwnPropertyDescriptor(globalThis, "indexedDB")

const oauthMethod: ProviderConnectMethod = { id: "oauth", type: "oauth", label: "Sign in" }

const authorization: ProviderAuthorization = {
  attemptID: "att_1",
  url: "https://auth.openai.com/oauth/authorize",
  instructions: "",
  mode: "auto",
  time: { created: 0, expires: 60_000 },
}

function enterWaitingState() {
  const loaded = transitionProviderConnect(startProviderConnect().state, {
    type: "integration.loaded",
    attempt: 0,
    catalog: { methods: [oauthMethod] },
    manual: true,
  })
  const selected = transitionProviderConnect(loaded.state, { type: "method.selected", index: 0 })
  const start = selected.effects.find((effect) => effect.type === "start")
  if (start?.type !== "start") throw new Error("expected a start effect")
  return transitionProviderConnect(selected.state, {
    type: "oauth.started",
    attempt: start.attempt,
    authorization,
  }).state
}

async function flushMicrotasks() {
  for (let i = 0; i < 6; i++) await Promise.resolve()
}

beforeEach(() => {
  Object.defineProperty(globalThis, "indexedDB", {
    configurable: true,
    writable: true,
    value: { open: () => ({ addEventListener: () => {} }) },
  })
})

afterEach(() => {
  delete (window as WebKitWindow).webkit
  if (originalIndexedDB) {
    Object.defineProperty(globalThis, "indexedDB", originalIndexedDB)
  } else {
    delete (globalThis as { indexedDB?: unknown }).indexedDB
  }
})

describe("runOpenBrowserEffect", () => {
  test("invokes platform.openBrowser synchronously inside the click gesture and reports opened outcome", async () => {
    const calls: string[] = []
    const events: ProviderConnectEvent[] = []
    let outcome: () => Promise<boolean> = () => Promise.resolve(true)

    const platform = {
      openExternal() {},
      openBrowser(url: string) {
        calls.push(url)
        return outcome()
      },
    }

    const effect = { type: "open.browser" as const, attemptID: authorization.attemptID, url: authorization.url }

    runOpenBrowserEffect(platform, effect, (event) => events.push(event))
    // Must execute synchronously before returning so browser user-gesture popup/bridge checks succeed.
    expect(calls).toEqual([authorization.url])

    await flushMicrotasks()
    expect(events).toEqual([{ type: "browser.opened", attemptID: authorization.attemptID, opened: true }])

    outcome = () => Promise.resolve(false)
    runOpenBrowserEffect(platform, effect, (event) => events.push(event))
    expect(calls).toEqual([authorization.url, authorization.url])

    await flushMicrotasks()
    expect(events).toEqual([
      { type: "browser.opened", attemptID: authorization.attemptID, opened: true },
      { type: "browser.opened", attemptID: authorization.attemptID, opened: false },
    ])

    outcome = () => {
      throw new Error("sync failure")
    }
    runOpenBrowserEffect(platform, effect, (event) => events.push(event))
    await flushMicrotasks()
    expect(events[2]).toEqual({ type: "browser.opened", attemptID: authorization.attemptID, opened: false })

    outcome = () => Promise.reject(new Error("async failure"))
    runOpenBrowserEffect(platform, effect, (event) => events.push(event))
    await flushMicrotasks()
    expect(events[3]).toEqual({ type: "browser.opened", attemptID: authorization.attemptID, opened: false })
  })

  test("falls back synchronously to platform.openExternal when openBrowser is not provided", async () => {
    const externalCalls: string[] = []
    const events: ProviderConnectEvent[] = []

    runOpenBrowserEffect(
      {
        openExternal(url) {
          externalCalls.push(url)
        },
      },
      { type: "open.browser", attemptID: authorization.attemptID, url: authorization.url },
      (event) => events.push(event),
    )

    expect(externalCalls).toEqual([authorization.url])
    await flushMicrotasks()
    expect(events).toEqual([{ type: "browser.opened", attemptID: authorization.attemptID, opened: true }])
  })

  test("sets browserFailed when createWebPlatform reports a blocked popup and clears it when the native bridge succeeds", async () => {
    const open = spyOn(window, "open").mockImplementation(() => null)
    try {
      const { platform } = createWebPlatform("1.0.0")
      let state = enterWaitingState()

      const clickBlocked = transitionProviderConnect(state, { type: "browser.open" })
      state = clickBlocked.state
      const effect = clickBlocked.effects.find((item) => item.type === "open.browser")
      if (effect?.type !== "open.browser") throw new Error("expected open.browser effect")

      runOpenBrowserEffect(platform, effect, (event) => {
        state = transitionProviderConnect(state, event).state
      })
      expect(open).toHaveBeenCalledTimes(1)

      await flushMicrotasks()
      expect(selectProviderConnectView(state).browserFailed).toBe(true)

      const sent: string[] = []
      ;(window as WebKitWindow).webkit = {
        messageHandlers: {
          ocgnullOpenExternal: {
            postMessage(url: string) {
              sent.push(url)
              return Promise.resolve(true)
            },
          },
        },
      }

      const clickBridge = transitionProviderConnect(state, { type: "browser.open" })
      state = clickBridge.state
      const bridgeEffect = clickBridge.effects.find((item) => item.type === "open.browser")
      if (bridgeEffect?.type !== "open.browser") throw new Error("expected open.browser effect")

      runOpenBrowserEffect(platform, bridgeEffect, (event) => {
        state = transitionProviderConnect(state, event).state
      })
      expect(sent).toEqual([authorization.url])

      await flushMicrotasks()
      expect(selectProviderConnectView(state).browserFailed).toBe(false)
    } finally {
      open.mockRestore()
    }
  })
})
