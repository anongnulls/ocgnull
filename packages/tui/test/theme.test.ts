import { expect, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { RGBA, type TerminalColors } from "@opentui/core"
import { ActionState, ActionVariant, FeedbackKind, resolveThemeDocument } from "@opencode/theme/tui"
import { allThemes, hasTheme, getOpenCodeClassicTheme, getOpenCodeTheme, parseTheme, resolveTheme } from "../src/theme"
import { createComponentTheme } from "../src/theme/component"
import { discoverThemes } from "../src/theme/discovery"
import { configDirectories } from "../src/util/config-directories"
import { terminalMode } from "../src/theme/system"
import opencodeSource from "../src/theme/assets/opencode.json" with { type: "json" }
import type { ThemeV1Json } from "@opencode/theme/tui/v1"
import { tmpdir } from "./fixture/fixture"

const opencodeV1 = opencodeSource as ThemeV1Json

function colors(value: unknown): RGBA[] {
  if (value instanceof RGBA) return [value]
  if (!value || typeof value !== "object") return []
  return Object.values(value).flatMap(colors)
}

function expectReadable(ink: RGBA, fill: RGBA) {
  // For neutral RGB, relative luminance is the linear value of any one channel.
  const luminance = ({ r }: RGBA) => (r <= 0.04045 ? r / 12.92 : ((r + 0.055) / 1.055) ** 2.4)
  const a = luminance(ink)
  const b = luminance(fill)
  expect((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)).toBeGreaterThanOrEqual(4.5)
}

for (const mode of ["dark", "light"] as const) {
  test(`default ${mode} surfaces use opaque RGB, readable controls and inverted focus`, () => {
    const palette = mode === "dark" ? [0, 13, 255, 235, 176, 120] : [255, 245, 0, 20, 82, 115]
    const [ground, subtle, peak] = palette
    const theme = resolveThemeDocument(parseTheme(allThemes().ocgnull), mode)
    const dialog = theme.surface("dialog")
    const roles = [
      theme.background.base,
      theme.background.raised.base,
      theme.markdown.heading,
      theme.text.base,
      theme.text.muted,
      theme.text.faint,
    ]
    expect(roles.map((color) => color.toInts()[0])).toEqual(palette)
    expect(dialog.background.base.toInts()[0]).toBe(subtle)
    for (const view of [theme, dialog, theme.surface("dialog.footer")]) {
      const { text, background } = view
      const invalid = colors(view).filter((color) => {
        const [r, g, b, a] = color.toInts()
        return color.intent !== "rgb" || a !== 255 || r !== g || g !== b || !palette.includes(r)
      })
      expect(invalid).toEqual([])
      expect(text.selection.toInts()[0]).toBe(ground)
      expect(background.selection.toInts()[0]).toBe(peak)
      for (const ink of [text.base, text.muted, text.faint, ...colors(view.syntax), ...colors(view.markdown)]) {
        expectReadable(ink, background.base)
      }
      for (const kind of FeedbackKind.literals) {
        expectReadable(text.feedback[kind].base, background.feedback[kind].base)
        expectReadable(text.feedback[kind].muted, background.feedback[kind].base)
      }
      for (const row of ["added", "removed"] as const) {
        expectReadable(view.diff.text[row], view.diff.background[row])
        expectReadable(view.diff.highlight[row], view.diff.background[row])
        expectReadable(view.diff.lineNumber.text, view.diff.lineNumber.background[row])
      }
      for (const state of ["base", ...ActionState.literals] as const) {
        expectReadable(text.formfield[state], background.formfield[state])
        for (const action of ActionVariant.literals) {
          expectReadable(text.action[action][state], background.action[action][state])
          if (state !== "focused" && state !== "pressed") continue
          expect(text.action[action][state].toInts()[0]).toBe(ground)
          expect(background.action[action][state].toInts()[0]).toBe(peak)
        }
      }
    }
  })

  test(`switching ${mode} themes restores both the main view and an open dialog`, () => {
    const sources = allThemes()
    const resolve = (name: string) => resolveThemeDocument(parseTheme(sources[name], name), mode)
    let active = resolve("ocgnull")
    const theme = createComponentTheme(() => active)
    const dialog = theme.surface("dialog")
    const before = [theme.text.base, dialog.background.base, dialog.text.action.primary.focused]
    const primary = RGBA.fromHex(mode === "dark" ? "#fab283" : "#3b7dd8")
    expect(resolveTheme(opencodeV1, mode).primary.equals(primary)).toBeTrue()
    active = resolve("opencode")
    expect(theme.syntax.function.equals(primary)).toBeTrue()
    active = resolve("opencode-classic")
    expect(theme.hue.interactive[200].equals(primary)).toBeTrue()
    active = resolve("gruvbox")
    expect(theme.text.base.toInts()).toEqual(mode === "dark" ? [235, 219, 178, 255] : [60, 56, 54, 255])
    expect(dialog.background.base.toInts()).toEqual(mode === "dark" ? [60, 56, 54, 255] : [235, 219, 178, 255])
    active = resolve("ocgnull")
    expect([theme.text.base, dialog.background.base, dialog.text.action.primary.focused]).toEqual(before)
  })
}

test("rejects unrecognized theme structures", () => {
  expect(() => parseTheme({})).toThrow()
  expect(() => parseTheme({ version: 3 })).toThrow("Invalid theme")
})

test("registers opencode as a native V2 theme", () => {
  expect(allThemes().opencode).toBe(getOpenCodeTheme())
  expect(parseTheme(getOpenCodeClassicTheme()).base).toBeDefined()
})

test("keeps the experimental opencode2 theme out of the global theme list", () => {
  expect(allThemes().opencode2).toBeUndefined()
  expect(hasTheme("opencode2")).toBe(false)
})

test("detects V1 themes from their theme field and caches migrations", () => {
  const unversioned = structuredClone(opencodeV1)
  const explicit = { ...structuredClone(opencodeV1), version: 1 }
  const first = parseTheme(unversioned, "unversioned")
  const second = parseTheme(explicit, "explicit")

  expect(first.base).toBeDefined()
  expect(second.base).toBeDefined()
  expect(parseTheme(unversioned, "unversioned")).toBe(first)
  expect(parseTheme(explicit, "explicit")).toBe(second)
})

test("decodes native V2 themes lazily once", () => {
  const source = {
    base: getOpenCodeClassicTheme().base,
    light: { ...getOpenCodeClassicTheme().light, categorical: ["red"] },
  } as const

  const document = parseTheme(source)
  expect(document.light?.categorical).toEqual(["red"])
  expect(parseTheme(source)).toBe(document)
})

test("rejects invalid V2 themes when parsing", () => {
  expect(() => parseTheme({ light: { categorical: [] } }, "invalid-v2")).toThrow("Invalid theme: invalid-v2")
})

test("rejects invalid V1 themes when parsing", () => {
  const source = structuredClone(opencodeV1)
  source.defs = { ...source.defs, one: "two", two: "one" }
  source.theme.primary = "one"

  expect(() => parseTheme(source)).toThrow("Circular color reference")
})

test("replacement sources receive independent parse caches", () => {
  const first = structuredClone(opencodeV1)
  const second = structuredClone(opencodeV1)
  second.theme.primary = "#123456"

  const previous = parseTheme(first)
  const next = parseTheme(second)
  expect(next).not.toBe(previous)
  expect(parseTheme(second)).toBe(next)
})

test("hasTheme checks theme presence", () => {
  expect(hasTheme("missing-theme")).toBe(false)
  expect(hasTheme("opencode")).toBe(true)
})

test("resolveTheme rejects circular color refs", () => {
  const item = structuredClone(opencodeV1)
  item.defs = { ...item.defs, one: "two", two: "one" }
  item.theme.primary = "one"
  expect(() => resolveTheme(item, "dark")).toThrow("Circular color reference")
})

test("resolveTheme preserves full theme numeric color and marker semantics", () => {
  const item = structuredClone(opencodeV1)
  item.theme.primary = 6
  delete item.theme.selectedListItemText

  const theme = resolveTheme(item, "dark")
  expect(theme.primary.intent).toBe("rgb")
  expect(theme.selectedListItemText).toBe(theme.background)
  expect(theme._hasSelectedListItemText).toBe(false)
})

function terminalColors(defaultBackground: string | null, palette: Array<string | null> = []): TerminalColors {
  return {
    palette,
    defaultForeground: null,
    defaultBackground,
    cursorColor: null,
    mouseForeground: null,
    mouseBackground: null,
    tekForeground: null,
    tekBackground: null,
    highlightBackground: null,
    highlightForeground: null,
  }
}

test("terminalMode derives mode from refreshed background", () => {
  expect(terminalMode(terminalColors("#fbf1c7"))).toBe("light")
  expect(terminalMode(terminalColors("#1a1b26"))).toBe("dark")
})

test("terminalMode does not derive mode from ANSI slot zero", () => {
  expect(terminalMode(terminalColors(null, ["#000000"]))).toBeUndefined()
})

test("custom theme precedence follows directory order", async () => {
  await using tmp = await tmpdir()
  const global = path.join(tmp.path, "global")
  const project = path.join(tmp.path, "project")
  await mkdir(path.join(global, "themes"), { recursive: true })
  await mkdir(path.join(project, "themes"), { recursive: true })
  await writeFile(path.join(global, "themes", "custom.json"), JSON.stringify({ source: "global" }))
  await writeFile(path.join(project, "themes", "custom.json"), JSON.stringify({ source: "project" }))

  await expect(discoverThemes([global, project])).resolves.toEqual({ custom: { source: "project" } })
})

test("theme directories include global config before project directories", async () => {
  await using tmp = await tmpdir()
  const global = path.join(tmp.path, "global")
  const project = path.join(tmp.path, "repo", "package")
  await mkdir(path.join(global, "themes"), { recursive: true })
  await mkdir(path.join(project, ".ocgnull", "themes"), { recursive: true })
  await writeFile(path.join(global, "themes", "global.json"), JSON.stringify({ source: "global" }))
  await writeFile(path.join(project, ".ocgnull", "themes", "project.json"), JSON.stringify({ source: "project" }))

  await expect(discoverThemes(configDirectories(global, project))).resolves.toEqual({
    global: { source: "global" },
    project: { source: "project" },
  })
})
