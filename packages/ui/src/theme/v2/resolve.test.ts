import { describe, expect, test } from "bun:test"
import { contrastRatio } from "../color"
import type { DesktopTheme, HexColor, ResolvedV2Theme } from "../types"
import { resolveThemeV2, resolveThemeVariantV2, themeV2ToCss } from "./resolve"

const theme: DesktopTheme = await Bun.file(new URL("../themes/oc-2.json", import.meta.url)).json()

const studio: DesktopTheme = await Bun.file(new URL("../themes/studio.json", import.meta.url)).json()

const themesDir = new URL("../themes/", import.meta.url)

// Monochrome and Studio ship authored v2 surfaces. All other bundled themes use the generated v1 bridge.
const generatedThemeFiles = Array.from(new Bun.Glob("*.json").scanSync({ cwd: Bun.fileURLToPath(themesDir) }))
  .filter((name) => name !== "oc-2.json" && name !== "studio.json")
  .sort()

describe("icon emphasis", () => {
  test.each(["light", "dark"] as const)("OC-2 %s icons increase in contrast from faint to base", (mode) => {
    expectIconEmphasis(resolveThemeV2(theme)[mode])
  })

  test.each(["light", "dark"] as const)("Studio %s icons increase in contrast from faint to base", (mode) => {
    expectIconEmphasis(resolveThemeV2(studio)[mode])
  })

  test.each([false, true])("custom theme fallbacks preserve icon emphasis (dark: %s)", (dark) => {
    expectIconEmphasis(resolveThemeVariantV2({ ...theme[dark ? "dark" : "light"], v2Overrides: undefined }, dark))
  })
})

describe("focus ring colour", () => {
  test.each([
    { mode: "light", oc2: "#000000ff", custom: "var(--v2-blue-500)" },
    { mode: "dark", oc2: "#ffffffff", custom: "var(--v2-blue-400)" },
  ] as const)(
    "$mode uses pure monochrome Peak focus token in oc-2 and custom fallback token",
    ({ mode, oc2, custom }) => {
      expect(resolveThemeV2(theme)[mode]["v2-border-border-focus"]).toBe(oc2)
      expect(resolveThemeV2(studio)[mode]["v2-border-border-focus"]).toBe(custom)
      expect(
        resolveThemeVariantV2({ ...theme[mode], v2Overrides: undefined }, mode === "dark")["v2-border-border-focus"],
      ).toBe(custom)
    },
  )

  test("a custom theme can override the focus ring colour", () => {
    const tokens = resolveThemeVariantV2(
      { ...theme.dark, v2Overrides: { "v2-border-border-focus": "var(--v2-green-500)" } },
      true,
    )

    expect(tokens["v2-border-border-focus"]).toBe("var(--v2-green-500)")
  })
})

describe("contrast icon-button tokens", () => {
  test("OC-2 dark mode uses a pure white contrast button and pure black inverse icon", () => {
    const tokens = resolveThemeV2(theme).dark
    expect(tokens["v2-background-bg-icon-button-contrast"]).toBe("#ffffffff")
    expect(tokens["v2-grey-400"]).toBe("#b0b0b0ff")
    expect(tokens["v2-icon-icon-inverse"]).toBe(tokens["v2-background-bg-base"])
    expect(tokens["v2-grey-1100"]).toBe("#0d0d0dff")
    expect(tokens["v2-background-bg-contrast"]).toBe("#ffffffff")
    expect(tokens["v2-text-text-contrast"]).toBe("#000000ff")
  })

  test("OC-2 light mode uses pure black contrast button and pure white contrast text", () => {
    const tokens = resolveThemeV2(theme).light
    expect(tokens["v2-background-bg-icon-button-contrast"]).toBe("#000000ff")
    expect(tokens["v2-background-bg-contrast"]).toBe("#000000ff")
    expect(tokens["v2-text-text-contrast"]).toBe("#ffffffff")
  })

  test("Studio retains its light and dark contrast surfaces", () => {
    const { light, dark } = resolveThemeV2(studio)
    expect(dark["v2-background-bg-icon-button-contrast"]).toBe("var(--v2-grey-400)")
    expect(dark["v2-grey-400"]).toBe("#dbdbdbff")
    expect(dark["v2-icon-icon-inverse"]).toBe(dark["v2-background-bg-base"])
    expect(dark["v2-grey-1100"]).toBe("#161616ff")
    expect(dark["v2-background-bg-contrast"]).toBe("var(--v2-grey-700)")
    expect(dark["v2-text-text-contrast"]).toBe("var(--v2-grey-50)")
    expect(light["v2-background-bg-icon-button-contrast"]).toBe("var(--v2-background-bg-contrast)")
    expect(light["v2-background-bg-contrast"]).toBe("var(--v2-grey-1000)")
    expect(light["v2-text-text-contrast"]).toBe("var(--v2-grey-50)")
  })

  test.each([false, true])("custom themes without the new token receive a fallback (dark: %s)", (dark) => {
    const tokens = resolveThemeVariantV2({ ...theme.dark, v2Overrides: undefined }, dark)
    expect(tokens["v2-background-bg-icon-button-contrast"]).toBe(
      dark ? "var(--v2-grey-400)" : "var(--v2-background-bg-contrast)",
    )
    expect(themeV2ToCss(tokens)).toContain(
      `--v2-background-bg-icon-button-contrast: ${tokens["v2-background-bg-icon-button-contrast"]};`,
    )
  })

  test("custom themes can override the icon-button background independently", () => {
    const tokens = resolveThemeVariantV2(
      {
        ...theme.dark,
        v2Overrides: { ...theme.dark.v2Overrides, "v2-background-bg-icon-button-contrast": "#dddddd" },
      },
      true,
    )

    expect(tokens["v2-background-bg-icon-button-contrast"]).toBe("#dddddd")
    expect(tokens["v2-background-bg-contrast"]).toBe("#ffffffff")
  })
})

describe("Monochrome surfaces", () => {
  test.each([
    { mode: "light", base: "#ffffffff", layer: "#f5f5f5ff", scrim: "rgba(255, 255, 255, 0.72)" },
    { mode: "dark", base: "#000000ff", layer: "#0d0d0dff", scrim: "rgba(0, 0, 0, 0.68)" },
  ] as const)("$mode separates raised surfaces using neutral tones", ({ mode, base, layer, scrim }) => {
    const tokens = resolveThemeV2(theme)[mode]
    expect(tokens["v2-background-bg-base"]).toBe(base)
    expect(tokens["v2-background-bg-layer-01"]).toBe(layer)
    expect(tokens["v2-background-bg-layer-02"]).toBe(layer)
    expect(tokens["v2-overlay-simple-overlay-scrim"]).toBe(scrim)
    expect(tokens["v2-elevation-overlay"]).toBe("none")
  })
})

describe("input elevation", () => {
  test.each([
    {
      mode: "light",
      input:
        "0px 0px 0px 0px var(--v2-alpha-dark-0), 0px 0px 0px 0.5px var(--v2-alpha-dark-14), 0px 1px 1.5px 0px var(--v2-alpha-dark-10)",
      button:
        "0px 0px 0px 0px var(--v2-alpha-dark-0), 0px 0px 0px 0.5px var(--v2-alpha-dark-14), 0px 1px 1.5px 0px var(--v2-alpha-dark-10)",
    },
    {
      mode: "dark",
      input:
        "0px -0.5px 0px 0px var(--v2-alpha-light-6), 0px 0px 0px 0.5px var(--v2-alpha-light-16), 0px 1px 2px 0px var(--v2-alpha-dark-0)",
      button:
        "0px -0.5px 0px 0px var(--v2-alpha-light-10), 0px 0px 0px 0.5px var(--v2-alpha-light-20), 0px 1px 2px 0px var(--v2-alpha-dark-40)",
    },
  ] as const)(
    "$mode enforces zero elevation in OC-2 and preserves custom-theme fallbacks",
    ({ mode, input, button }) => {
      const oc2 = resolveThemeV2(theme)[mode]
      expect(oc2["v2-elevation-input"]).toBe("none")
      expect(oc2["v2-elevation-button-neutral"]).toBe("none")

      const authored = resolveThemeV2(studio)[mode]
      expect(authored["v2-elevation-input"]).toBe(input)
      expect(authored["v2-elevation-button-neutral"]).toBe(button)

      const custom = resolveThemeVariantV2({ ...theme[mode], v2Overrides: undefined }, mode === "dark")
      expect(custom["v2-elevation-input"]).toBe(input)
      expect(custom["v2-elevation-button-neutral"]).toBe(button)
    },
  )
})

describe("bundled theme accessibility and hierarchy", () => {
  test("OC-2 default theme keeps its own v1 surface tokens untouched", () => {
    const resolved = resolveThemeV2(theme)

    expect(resolved.light["background-stronger"]).toBeUndefined()
    expect(resolved.dark["background-stronger"]).toBeUndefined()
  })

  test("Studio keeps its own v1 surface tokens untouched", () => {
    const resolved = resolveThemeV2(studio)
    expect(resolved.light["background-stronger"]).toBeUndefined()
    expect(resolved.dark["background-stronger"]).toBeUndefined()
  })

  test("custom theme v1 surface overrides are not overwritten by the code/diff bridge", () => {
    const resolved = resolveThemeVariantV2(
      { ...theme.dark, v2Overrides: undefined, overrides: { "background-base": "#00000080" } },
      true,
    )

    expect(resolved["background-base"]).toBeUndefined()
    expect(resolved["background-stronger"]).toBe("var(--v2-background-bg-layer-01)")
  })

  test.each(generatedThemeFiles)("%s meets WCAG 2.2 contrast, code surface, and emphasis contracts", async (file) => {
    const bundled: DesktopTheme = await Bun.file(new URL(file, themesDir)).json()
    const resolved = resolveThemeV2(bundled)

    for (const mode of ["light", "dark"] as const) {
      const tokens = resolved[mode]
      const color = (key: string) => resolveHex(tokens, key)
      const bgBase = color("v2-background-bg-base")
      const bgAccent = color("v2-background-bg-accent")
      const bgContrast = color("v2-background-bg-contrast")
      const bgIconContrast = color("v2-background-bg-icon-button-contrast")
      const bgInverse = color("v2-background-bg-inverse")

      expectIconEmphasis(tokens)
      expect(tokens["background-stronger"], `${file} (${mode}) background-stronger`).toBe(
        "var(--v2-background-bg-layer-01)",
      )
      expect(contrastRatio(color("v2-text-text-base"), bgBase), `${file} (${mode}) text-base`).toBeGreaterThanOrEqual(7)
      expect(contrastRatio(color("v2-text-text-muted"), bgBase), `${file} (${mode}) text-muted`).toBeGreaterThanOrEqual(
        4.5,
      )
      expect(contrastRatio(color("v2-text-text-faint"), bgBase), `${file} (${mode}) text-faint`).toBeGreaterThanOrEqual(
        3,
      )
      expect(contrastRatio(color("v2-text-text-faint"), bgBase), `${file} (${mode}) faint < muted`).toBeLessThan(
        contrastRatio(color("v2-text-text-muted"), bgBase),
      )
      expect(
        contrastRatio(color("v2-text-text-accent"), bgBase),
        `${file} (${mode}) text-accent`,
      ).toBeGreaterThanOrEqual(4.5)
      expect(
        contrastRatio(color("v2-text-text-contrast"), bgAccent),
        `${file} (${mode}) text-on-accent`,
      ).toBeGreaterThanOrEqual(4.5)
      expect(
        contrastRatio(color("v2-text-text-contrast"), bgContrast),
        `${file} (${mode}) text-on-contrast`,
      ).toBeGreaterThanOrEqual(4.5)
      expect(
        contrastRatio(color("v2-text-text-inverse"), bgInverse),
        `${file} (${mode}) text-inverse`,
      ).toBeGreaterThanOrEqual(4.5)
      expect(
        contrastRatio(color("v2-icon-icon-inverse"), bgIconContrast),
        `${file} (${mode}) icon-on-contrast-btn`,
      ).toBeGreaterThanOrEqual(4.5)
      expect(
        contrastRatio(color("v2-border-border-focus"), bgBase),
        `${file} (${mode}) border-focus`,
      ).toBeGreaterThanOrEqual(3)

      for (const state of ["success", "warning", "danger", "info"] as const) {
        expect(
          contrastRatio(color(`v2-state-fg-${state}`), color(`v2-state-bg-${state}`)),
          `${file} (${mode}) state-${state}`,
        ).toBeGreaterThanOrEqual(4.5)
      }
    }
  })
})

function resolveHex(tokens: ResolvedV2Theme, key: string): HexColor {
  const resolve = (value: string): HexColor => {
    if (value.startsWith("var(--")) return resolve(tokens[value.slice(6, -1)])

    // SAFETY: every non-reference token passed to resolveHex in these tests is a hex color.
    return value as HexColor
  }

  return resolve(tokens[key])
}

function expectIconEmphasis(tokens: ResolvedV2Theme) {
  const background = resolveHex(tokens, "v2-background-bg-base")
  const contrast = (role: string) => contrastRatio(resolveHex(tokens, `v2-icon-icon-${role}`), background)
  expect(contrast("faint")).toBeLessThan(contrast("muted"))
  expect(contrast("muted")).toBeLessThan(contrast("base"))
}
