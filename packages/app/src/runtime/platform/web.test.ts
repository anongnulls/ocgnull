import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { createWebPlatform, openBrowser, openExternal } from "./web"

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

function setBridge(postMessage?: (url: string) => unknown) {
  const host = window as WebKitWindow
  if (!postMessage) {
    delete host.webkit
    return
  }
  host.webkit = {
    messageHandlers: {
      ocgnullOpenExternal: { postMessage },
    },
  }
}

beforeEach(() => {
  Object.defineProperty(globalThis, "indexedDB", {
    configurable: true,
    writable: true,
    value: { open: () => ({ addEventListener: () => {} }) },
  })
})

afterEach(() => {
  setBridge(undefined)
  if (originalIndexedDB) {
    Object.defineProperty(globalThis, "indexedDB", originalIndexedDB)
  } else {
    delete (globalThis as { indexedDB?: unknown }).indexedDB
  }
})

describe("createWebPlatform external browser launching", () => {
  test("openExternal uses webkit.messageHandlers.ocgnullOpenExternal for http/https when available", () => {
    const sent: string[] = []
    setBridge((url) => {
      sent.push(url)
      return Promise.resolve(true)
    })
    const open = spyOn(window, "open").mockImplementation(() => null)

    try {
      const { platform } = createWebPlatform("1.0.0")
      platform.openExternal("https://auth.openai.com/oauth/authorize?client_id=1")
      platform.openExternal("http://example.invalid/callback")
      platform.openExternal("file:///etc/passwd")
      platform.openExternal("javascript:alert(1)")
      platform.openExternal("data:text/html,test")
      platform.openExternal("not a url")

      expect(sent).toEqual(["https://auth.openai.com/oauth/authorize?client_id=1", "http://example.invalid/callback"])
      expect(open).not.toHaveBeenCalled()
    } finally {
      open.mockRestore()
    }
  })

  test("openExternal falls back to window.open without the native bridge", () => {
    const open = spyOn(window, "open").mockImplementation(() => null)

    try {
      openExternal("https://auth.x.ai/oauth/authorize")
      openExternal("http://example.invalid/login")
      openExternal("mailto:user@example.invalid")
      openExternal("file:///etc/passwd")
      openExternal("javascript:alert(1)")

      expect(open.mock.calls).toEqual([
        ["https://auth.x.ai/oauth/authorize", "_blank", "noopener,noreferrer"],
        ["http://example.invalid/login", "_blank", "noopener,noreferrer"],
        ["mailto:user@example.invalid", "_blank", "noopener,noreferrer"],
      ])
    } finally {
      open.mockRestore()
    }
  })

  test("openBrowser invokes the native bridge synchronously and reports boolean outcome", async () => {
    const calls: string[] = []
    let result: unknown = Promise.resolve(true)
    setBridge((url) => {
      calls.push(url)
      return result
    })
    const open = spyOn(window, "open").mockImplementation(() => ({}) as Window)

    try {
      const { platform } = createWebPlatform("1.0.0")

      const pending = platform.openBrowser!("https://auth.x.ai/oauth/authorize")
      expect(calls).toEqual(["https://auth.x.ai/oauth/authorize"])
      expect(await pending).toBe(true)

      result = Promise.resolve(false)
      expect(await platform.openBrowser!("https://auth.openai.com/oauth/authorize")).toBe(false)

      result = Promise.resolve("unexpected")
      expect(await platform.openBrowser!("https://auth.openai.com/oauth/authorize")).toBe(false)

      result = Promise.reject(new Error("bridge failed"))
      expect(await platform.openBrowser!("https://auth.openai.com/oauth/authorize")).toBe(false)

      setBridge(() => {
        throw new Error("sync bridge failure")
      })
      expect(await platform.openBrowser!("https://auth.openai.com/oauth/authorize")).toBe(false)

      expect(open).not.toHaveBeenCalled()
    } finally {
      open.mockRestore()
    }
  })

  test("openBrowser rejects non-http(s) URLs without calling bridge or window.open", async () => {
    const calls: string[] = []
    setBridge((url) => {
      calls.push(url)
      return Promise.resolve(true)
    })
    const open = spyOn(window, "open").mockImplementation(() => ({}) as Window)

    try {
      for (const value of [
        "file:///etc/passwd",
        "javascript:alert(1)",
        "mailto:user@example.invalid",
        "data:text/html,test",
        "/relative/path",
        "not a url",
      ]) {
        expect(await openBrowser(value)).toBe(false)
      }

      expect(calls).toEqual([])
      expect(open).not.toHaveBeenCalled()
    } finally {
      open.mockRestore()
    }
  })

  test("openBrowser uses window.open without bridge and reports popup blocks as false", async () => {
    const popup = {} as Window
    const open = spyOn(window, "open").mockImplementation(() => popup)

    try {
      const { platform } = createWebPlatform("1.0.0")
      const okPromise = platform.openBrowser!("https://auth.openai.com/oauth/authorize")
      expect(open).toHaveBeenCalledTimes(1)
      expect(open).toHaveBeenLastCalledWith("https://auth.openai.com/oauth/authorize", "_blank", "noopener,noreferrer")
      expect(await okPromise).toBe(true)

      open.mockImplementation(() => null)
      expect(await platform.openBrowser!("https://auth.x.ai/oauth/authorize")).toBe(false)
      expect(open).toHaveBeenCalledTimes(2)
    } finally {
      open.mockRestore()
    }
  })
})
