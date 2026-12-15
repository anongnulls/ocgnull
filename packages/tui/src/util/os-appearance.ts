import { spawn } from "node:child_process"
import { createInterface } from "node:readline"

type Appearance = "dark" | "light" | undefined
type Observe = (command: string[], line: (value: string) => void, timeout?: number) => () => void

// Read the initial preference after registering, so an appearance change cannot fall between the two.
const observer = String.raw`
ObjC.import("Foundation")
ObjC.bindFunction("getppid", ["int", []])
const parent = $.getppid()
const prefs = $.NSUserDefaults.standardUserDefaults
function report() {
  if (!prefs.synchronize) return
  const style = ObjC.unwrap(prefs.stringForKey("AppleInterfaceStyle"))
  const line = style === "Dark" ? "dark\n" : "light\n"
  $.NSFileHandle.fileHandleWithStandardOutput.writeData($(line).dataUsingEncoding($.NSUTF8StringEncoding))
}
const listener = $.NSDistributedNotificationCenter.defaultCenter.addObserverForNameObjectQueueUsingBlock(
  "AppleInterfaceThemeChangedNotification", $(), $(), report
)
report()
while (parent > 1 && $.getppid() === parent) {
  $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(5))
}
`

const observe: Observe = ([file, ...args], line, timeout) => {
  const child = spawn(file, args, { stdio: ["ignore", "pipe", "ignore"], env: { LC_ALL: "C" }, timeout })
  const reader = createInterface({ input: child.stdout })
  reader.on("line", line)
  const stop = () => {
    process.off("exit", stop)
    reader.close()
    if (child.exitCode === null && !child.killed) child.kill()
  }
  process.once("exit", stop)
  child.once("error", stop)
  child.once("close", stop)
  child.unref()
  if ("unref" in child.stdout && typeof child.stdout.unref === "function") child.stdout.unref()
  return stop
}

function portalAddress(env: NodeJS.ProcessEnv) {
  const address = env.DBUS_SESSION_BUS_ADDRESS ?? (env.XDG_RUNTIME_DIR && `unix:path=${env.XDG_RUNTIME_DIR}/bus`)
  // Never auto-launch a bus, accept a remote transport or allow a fallback address list.
  if (address && /^unix:(?:path=\/|abstract=)[^;,]+(?:,guid=[0-9a-f]{32})?$/i.test(address)) return address
}

const portal = "org.freedesktop.portal.Desktop"
const settings = "org.freedesktop.portal.Settings"
const group = "org.freedesktop.appearance"
const key = "color-scheme"

export function startOsAppearanceWatcher(
  onChange: (mode: Appearance) => void,
  { platform = process.platform, env = process.env, interactive = process.stdout.isTTY, run = observe } = {},
): () => void {
  if (!interactive || env.SSH_TTY || env.SSH_CONNECTION || env.SSH_CLIENT) return () => {}

  let stopped = false
  let current: Appearance
  const update = (mode: Appearance) => {
    if (stopped || current === mode) return
    current = mode
    onChange(mode)
  }

  if (platform === "darwin") {
    const stop = run(["/usr/bin/osascript", "-l", "JavaScript", "-e", observer], (line) => {
      if (line === "dark" || line === "light") update(line)
    })
    return () => {
      stopped = true
      stop()
    }
  }

  const address = platform === "linux" && portalAddress(env)
  if (!address) return () => {}
  const args = ["--address", address, "--dest", portal, "--object-path", "/org/freedesktop/portal/desktop"]
  const apply = (line: string) => {
    const value = /\buint32 ([012])\b/.exec(line)?.[1]
    if (value) update(value === "1" ? "dark" : value === "2" ? "light" : undefined)
  }

  // A signal can arrive before an earlier Settings.Read completes.
  let generation = 0
  let cancelRead: (() => void) | undefined
  const read = () => {
    const request = ++generation
    cancelRead?.()
    cancelRead = run(
      ["/usr/bin/gdbus", "call", ...args, "--method", `${settings}.Read`, group, key],
      (line) => {
        if (request === generation) apply(line)
      },
      1500,
    )
  }
  const stop = run(["/usr/bin/gdbus", "monitor", ...args], (line) => {
    if (stopped) return
    if (line.startsWith(`The name ${portal} is owned by`)) return read()
    if (!line.includes(`${settings}.SettingChanged ('${group}', '${key}',`)) return
    generation++
    apply(line)
  })
  read()
  return () => {
    stopped = true
    cancelRead?.()
    stop()
  }
}
