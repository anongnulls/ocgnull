import { expect, spyOn, test } from "bun:test"
import fs from "node:fs"
import { observeAppearance } from "../src/util/terminal-canvas"
import { startOsAppearanceWatcher } from "../src/util/os-appearance"

function setup(platform: NodeJS.Platform, env: NodeJS.ProcessEnv = {}, interactive = true) {
  const events: ("dark" | "light" | undefined)[] = []
  const processes: { command: string[]; line(value: string): void; timeout?: number; stopped: boolean }[] = []
  const stop = startOsAppearanceWatcher((mode) => events.push(mode), {
    platform,
    env,
    interactive,
    run(command, line, timeout) {
      const process = { command, line, timeout, stopped: false }
      processes.push(process)
      return () => {
        process.stopped = true
      }
    },
  })
  return { events, processes, stop }
}

test("no appearance helpers for redirected streams or remote terminals", () => {
  for (const platform of ["darwin", "linux"] as const) {
    const env = { XDG_RUNTIME_DIR: "/run/user/1000" }
    expect(setup(platform, env, false).processes).toBeEmpty()
    for (const marker of ["SSH_TTY", "SSH_CONNECTION", "SSH_CLIENT"]) {
      expect(setup(platform, { ...env, [marker]: "present" }).processes).toBeEmpty()
    }
  }
  expect(setup("win32").processes).toBeEmpty()
})

test("macOS notifications ignore unexpected output, repeats and late answers", () => {
  const { events, processes, stop } = setup("darwin")
  expect(processes).toHaveLength(1)
  const [watcher] = processes
  expect(watcher.command[0]).toBe("/usr/bin/osascript")
  expect(watcher.command.at(-1)).toContain("AppleInterfaceThemeChangedNotification")
  watcher.line("failed")
  watcher.line("dark")
  watcher.line("dark")
  watcher.line("light")
  stop()
  watcher.line("dark")
  expect(events).toEqual(["dark", "light"])
  expect(watcher.stopped).toBe(true)
})

test("a portal lookup requires an unambiguous local Unix session bus", () => {
  expect(setup("linux").processes).toBeEmpty()
  for (const address of ["", "autolaunch:", "tcp:host=localhost", "unix:path=/run/bus;tcp:host=localhost"]) {
    expect(
      setup("linux", { XDG_RUNTIME_DIR: "/run/user/1000", DBUS_SESSION_BUS_ADDRESS: address }).processes,
    ).toBeEmpty()
  }
  const address = "unix:abstract=/tmp/bus,guid=1234567890abcdef1234567890abcdef"
  const { processes, stop } = setup("linux", { DBUS_SESSION_BUS_ADDRESS: address })
  expect(processes).toHaveLength(2)
  for (const process of processes) expect(process.command).toContain(address)
  stop()
})

const signal = (value: number, key = "color-scheme") =>
  `/org/freedesktop/portal/desktop: org.freedesktop.portal.Settings.SettingChanged ('org.freedesktop.appearance', '${key}', <uint32 ${value}>)`

test("portal settings follow the initial reply, changes and preference removal", () => {
  const { events, processes, stop } = setup("linux", { XDG_RUNTIME_DIR: "/run/user/1000" })
  const [watcher, read] = processes
  expect(watcher.command[1]).toBe("monitor")
  expect(read.command).toContain("unix:path=/run/user/1000/bus")
  expect(read.command).toContain("org.freedesktop.portal.Settings.Read")
  expect(read.timeout).toBeGreaterThan(0)
  read.line("(<<uint32 1>>,)")
  watcher.line(signal(1))
  watcher.line(signal(0, "contrast"))
  watcher.line(signal(2))
  watcher.line(signal(3))
  watcher.line(signal(0))
  stop()
  watcher.line(signal(2))
  expect(events).toEqual(["dark", "light", undefined])
  expect(processes.every((process) => process.stopped)).toBe(true)
})

test("a delayed portal read cannot replace a newer notification or a restarted portal", () => {
  const { events, processes, stop } = setup("linux", { XDG_RUNTIME_DIR: "/run/user/1000" })
  const [watcher, read] = processes
  watcher.line(signal(2))
  read.line("(<<uint32 1>>,)")
  watcher.line("The name org.freedesktop.portal.Desktop is owned by :1.10")
  expect(read.stopped).toBe(true)
  read.line("(<<uint32 0>>,)")
  processes[2].line("(<uint32 1>,)")
  stop()
  processes[2].line("(<uint32 2>,)")
  watcher.line("The name org.freedesktop.portal.Desktop is owned by :1.11")
  expect(processes).toHaveLength(3)
  expect(events).toEqual(["light", "dark"])
  expect(processes.every((process) => process.stopped)).toBe(true)
})

test("Mini sends the appearance query directly to the terminal outside the captured footer", () => {
  const isTTY = Object.getOwnPropertyDescriptor(process.stdout, "isTTY")
  const writes: string[] = []
  const original = fs.writeSync
  const direct = spyOn(fs, "writeSync").mockImplementation((...args) => {
    const [fd, data, offset, lengthOrEncoding, position] = args
    if (typeof data !== "string") {
      if (typeof lengthOrEncoding === "string") throw new TypeError("Expected a byte count")
      if (position != null && typeof position !== "number") throw new TypeError("Expected a file position")

      return original(fd, data, offset, lengthOrEncoding, position)
    }
    if (typeof lengthOrEncoding === "number") throw new TypeError("Expected a string encoding")
    if (fd !== process.stdout.fd) return original(fd, data, offset, lengthOrEncoding)

    writes.push(data)
    return data.length
  })
  const captured = spyOn(process.stdout, "write").mockReturnValue(true)
  Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true })
  try {
    const observer = observeAppearance(
      { externalOutputMode: "capture-stdout", prependInputHandler() {}, removeInputHandler() {} },
      () => {},
      () => () => {},
    )
    observer.dispose()
    expect(writes).toEqual(["\x1b[?2031h\x1b[?996n", "\x1b[?2031l"])
    expect(captured).not.toHaveBeenCalled()
  } finally {
    captured.mockRestore()
    direct.mockRestore()
    if (isTTY) Object.defineProperty(process.stdout, "isTTY", isTTY)
    else delete (process.stdout as { isTTY?: boolean }).isTTY
  }
})

test("a terminal mode report takes priority over OSC and later system changes", () => {
  let receive!: (sequence: string) => boolean
  let change!: (mode: "dark" | "light" | undefined) => void
  let stopped = 0
  let removed = false
  let events = 0
  const watcher = observeAppearance(
    {
      prependInputHandler(handler) {
        receive = handler
      },
      removeInputHandler(handler) {
        removed = handler === receive
      },
    },
    () => events++,
    (onChange) => {
      change = onChange
      return () => {
        stopped++
      }
    },
  )
  expect(watcher.current()).toBeUndefined()
  change("light")
  expect(watcher.current()).toBe("light")
  receive("\x1b[?997;1n")
  change("light")
  receive("\x1b]11;rgb:ffff/ffff/ffff\x07")
  expect(watcher.current()).toBe("dark")
  receive("\x1b[?997;2n")
  expect(watcher.current()).toBe("light")
  expect(events).toBe(3)
  watcher.dispose()
  watcher.dispose()
  receive("\x1b[?997;1n")
  change("dark")
  expect(events).toBe(3)
  expect(stopped).toBe(1)
  expect(removed).toBeTrue()
})
