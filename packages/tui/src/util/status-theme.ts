import { CliRenderEvents, type CliRenderer } from "@opentui/core"
import { createSignal } from "solid-js"
import type { Info } from "../config"
import { resolveRunTheme, RUN_THEME_MONO, RUN_THEME_MONO_LIGHT, type RunTheme } from "../mini/theme"
import { renderMonochrome } from "./ansi-monochrome"
import { observeAppearance } from "./terminal-canvas"

// A split footer must leave the preceding shell output and terminal palette alone.
export async function statusTheme(renderer: CliRenderer, selection: Info["theme"]) {
  if (selection?.name && selection.name !== "ocgnull") {
    const theme = await resolveRunTheme(renderer, selection)
    renderer.setBackgroundColor(theme.background)
    return () => theme
  }

  const fixed = selection?.mode === "dark" || selection?.mode === "light" ? selection.mode : undefined
  const [theme, setTheme] = createSignal<RunTheme>(RUN_THEME_MONO)
  const refresh = () => {
    const mode = fixed ?? appearance?.current() ?? renderer.themeMode ?? "dark"
    const active = mode === "light" ? RUN_THEME_MONO_LIGHT : RUN_THEME_MONO
    renderer.setBackgroundColor(active.background)
    setTheme(active)
  }
  let appearance: ReturnType<typeof observeAppearance> | undefined
  if (!fixed) {
    appearance = observeAppearance(renderer, refresh)
    renderer.on(CliRenderEvents.THEME_MODE, refresh)
    renderer.once(CliRenderEvents.DESTROY, () => {
      renderer.off(CliRenderEvents.THEME_MODE, refresh)
      appearance?.dispose()
    })
  }
  renderer.addPostProcessFn((buffer) => renderMonochrome(buffer, theme().appearance!, renderer))
  refresh()
  return theme
}
