import fs from "node:fs"
import path from "node:path"

const tuiDir = "packages/tui/src/theme/assets"
const webDir = "packages/ui/src/theme/themes"
const palette = {
  light: { bg: "#ffffff", subtle: "#f5f5f5", fgStrong: "#000000", fg: "#141414", secondary: "#525252", muted: "#737373" },
  dark: { bg: "#000000", subtle: "#0d0d0d", fgStrong: "#ffffff", fg: "#ebebeb", secondary: "#b0b0b0", muted: "#787878" },
}

function hex(value) {
  const lower = value?.toLowerCase()
  if (!/^#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/.test(lower)) return
  const full = lower.length <= 5 ? "#" + lower.slice(1).replace(/./g, "$&$&") : lower
  return full.length === 9 && full.endsWith("ff") ? full.slice(0, 7) : full
}

function relativeLuminance(color) {
  const normalized = hex(color)
  if (!normalized || normalized.length !== 7) return null
  const channel = (start) => {
    const s = Number.parseInt(normalized.slice(start, start + 2), 16) / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5)
}

function contrastRatio(fgColor, bgColor) {
  const l1 = relativeLuminance(fgColor)
  const l2 = relativeLuminance(bgColor)
  if (l1 === null || l2 === null) return null
  const lighter = Math.max(l1, l2)
  const darker = Math.min(l1, l2)
  return (lighter + 0.05) / (darker + 0.05)
}

// Alpha is independent of hue. Handle both comma and space separated components.
export function chromatic(value) {
  for (const [literal] of value.matchAll(/#[\da-f]{3,8}\b/gi)) {
    const full = hex(literal)
    if (!full || full.slice(1, 3) !== full.slice(3, 5) || full.slice(1, 3) !== full.slice(5, 7)) return true
  }
  for (const [, fn, args] of value.matchAll(/\b(rgba?|hsla?|(?:ok)?lch|(?:ok)?lab|color)\(([^)]*)/gi)) {
    const [a, b, c] = args
      .trim()
      .replace(/^s?rgb\s+/i, "")
      .split(/[,\s/]+/)
    if (/^(?:hsl|(?:ok)?lch)/i.test(fn)) {
      if (Number.parseFloat(b) !== 0) return true
    } else if (fn.endsWith("lab")) {
      if (Number.parseFloat(b) !== 0 || Number.parseFloat(c) !== 0) return true
    } else if (a !== "from" && !a.startsWith("var(")) {
      const component = (s) => (s?.endsWith("%") ? (Number(s.slice(0, -1)) * 255) / 100 : Number(s))
      if (component(a) !== component(b) || component(a) !== component(c)) return true
    }
  }
  return false
}

function checkThemes(root, read, fail) {
  const themes = new Map()
  for (const dir of [tuiDir, webDir]) {
    const files = fs.readdirSync(path.join(root, dir), { recursive: true })
    for (const name of files.filter((f) => f.endsWith(".json"))) {
      const file = path.join(dir, name)
      const json = JSON.parse(read(file))
      if (Object.hasOwn(json, "$schema")) fail(`Remove $schema from ${file}`)
      themes.set(file, json)
    }
  }
  const tui = themes.get(`${tuiDir}/v2/ocgnull.json`)
  const legacy = themes.get(`${tuiDir}/opencode.json`)
  const web = themes.get(`${webDir}/oc-2.json`)
  if (!tui || web?.id !== "oc-2" || !legacy) return fail("Missing web, terminal or legacy theme")

  // Categorical names reference hue aliases. They are not literal CSS colors.
  for (const [name, theme] of Object.entries({ tui, web })) {
    JSON.stringify(theme, (key, value) => {
      if (key === "categorical" || key === "name" || key === "id") return
      if (
        typeof value === "string" &&
        (chromatic(value) || !/^(?:#|\$|rgba?\(|var\(|none$|transparent$)/i.test(value))
      ) {
        fail(`Non-neutral or unknown ${name} token ${key}`)
      }
      return value
    })
  }
  const { text, background } = tui.base
  if (
    text.base !== "$hue.neutral.200" ||
    text.muted !== "$hue.neutral.300" ||
    text.faint !== "$hue.neutral.400" ||
    background.base !== "$hue.neutral.900" ||
    background.selection !== "$hue.neutral.100" ||
    text.selection !== "$hue.neutral.900"
  ) {
    fail("Terminal foreground, ground or selection does not use the neutral scale")
  }
  for (const [mode, { bg, subtle, fgStrong, fg, secondary, muted }] of Object.entries(palette)) {
    const hue = tui[mode].hue
    const scale = [fgStrong, fg, secondary, muted, muted, subtle, subtle, subtle, bg]
    if (hue.neutral !== "$hue.gray" || scale.some((color, i) => hex(hue.gray[(i + 1) * 100]) !== color)) {
      fail(`Invalid ${mode} terminal gray scale`)
    }
    const primary = legacy.defs[legacy.theme.primary[mode]]
    if (hex(primary) !== (mode === "light" ? "#3b7dd8" : "#fab283")) fail(`Legacy ${mode} primary color was changed`)

    const { overrides, v2Overrides } = web[mode]
    const base = {
      "surface-base": bg,
      "surface-raised-base": subtle,
      "text-strong": fgStrong,
      "text-base": fg,
      "text-weak": secondary,
      "text-weaker": muted,
    }
    const v2 = {
      "v2-background-bg-base": bg,
      "v2-text-text-base": fg,
      "v2-text-text-muted": secondary,
      "v2-text-text-faint": muted,
    }
    for (const [key, color] of Object.entries({ ...base, ...v2 })) {
      if (hex((key.startsWith("v2-") ? v2Overrides : overrides)[key]) !== color)
        fail(`Invalid ${mode} web token ${key}`)
    }
    const contrastPairs = [
      ["text-base", overrides["text-base"], "surface-base", overrides["surface-base"]],
      ["v2-text-text-base", v2Overrides["v2-text-text-base"], "v2-background-bg-base", v2Overrides["v2-background-bg-base"]],
      ["v2-text-text-muted", v2Overrides["v2-text-text-muted"], "v2-background-bg-base", v2Overrides["v2-background-bg-base"]],
      ["v2-text-text-faint", v2Overrides["v2-text-text-faint"], "v2-background-bg-base", v2Overrides["v2-background-bg-base"]],
      ["text-on-critical-base", overrides["text-on-critical-base"], "surface-critical-strong", overrides["surface-critical-strong"]],
      ["v2-state-fg-danger", v2Overrides["v2-state-fg-danger"], "v2-background-bg-base", v2Overrides["v2-background-bg-base"]],
      ["v2-state-fg-danger", v2Overrides["v2-state-fg-danger"], "v2-state-bg-danger", v2Overrides["v2-state-bg-danger"]],
    ]
    for (const [fgName, fgVal, bgName, bgVal] of contrastPairs) {
      const ratio = contrastRatio(fgVal, bgVal)
      if (ratio === null || ratio < 4.5) {
        fail(`Insufficient WCAG contrast (${ratio?.toFixed(2) ?? "invalid"}:1 < 4.5:1) for ${mode} ${fgName} on ${bgName}`)
      }
    }
  }
}

function decoration(key, value) {
  if (key === "filter") return /drop-shadow\(/i.test(value)
  if (key === "box-shadow" || key === "text-shadow") return value !== "none"
  if (!/^(?:outline|border(?:-(?:top|right|bottom|left|(?:block|inline)(?:-start|-end)?))?)(?:-width)?$/.test(key))
    return false
  return !/^(?:none|0(?:px)?(?:\s+0(?:px)?)*)$/.test(value)
}

function* rules(css) {
  const stack = []
  for (const [, token, delimiter] of css.matchAll(/([^;{}]*)([;{}])/g)) {
    if (delimiter === "{") {
      const selector = token.trim().replace(/["']/g, "").replace(/\s+/g, " ")
      const parent = stack.at(-1)
      const targets = selector.split(/\s*,\s*(?![^()]*\))/)
      const alternate = parent?.alternate || targets.every((s) =>
        /^(?:html)?\[data-theme=(?!oc-2\])[^\]]+\]/.test(s) ||
        /^(?::root|html):not\(\[data-theme=oc-2\]\)/.test(s),
      )
      const active = parent?.active || targets.some((s) =>
        /^(?:html)?\[data-theme=oc-2\]|^:root:not\(\[data-theme\]\)/.test(s),
      )
      stack.push({ selector, declarations: new Map(), active, alternate, targets })
      continue
    }
    const rule = stack.at(-1)
    if (!rule) continue
    const colon = token.indexOf(":")
    if (colon > 0)
      rule.declarations.set(
        token.slice(0, colon).trim(),
        token
          .slice(colon + 1)
          .trim()
          .replace(/\s*!\s*important$/i, "!important"),
      )
    if (delimiter === "}") yield stack.pop()
  }
}

export function checkStyles(files, read, fail) {
  const expected = new Set(["*", ":before", ":after"])
  const missing = new Set(["light", "dark"])
  const shadowVars = new Set(["--file-tree-focus-outline", "--line-comment-border", "--line-comment-focus-outline"])
  let icons = false
  let appIcons = false
  for (const file of files) {
    const css = read(file)
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/url\([^)]*\)/gi, "url()")
    let count = 0
    for (const { selector, declarations: props, alternate, active, targets } of rules(css)) {
      count += props.size
      if (alternate) continue
      for (const [key, value] of props) {
        // Unscoped base palettes supply the theme picker and other themes. Audit the selected overrides above.
        const fallback = key.startsWith("--") && !active && /^:root(?:\b|,)/.test(selector)
        if (!fallback && chromatic(value)) fail(`Chromatic ${key} in ${file} (${selector.slice(0, 100)})`)
        if ((active || value.endsWith("!important")) && decoration(key, value.replace(/!important$/, ""))) {
          fail(`Visible ${key} in ${file} (${selector.slice(0, 100)})`)
        }
      }
      if (/grayscale\(/.test(props.get("filter"))) {
        if (!targets.every((s) => /^html\[data-theme=oc-2\] .+/.test(s) && !/ (?:body|img|video|iframe|\*)$/.test(s))) {
          fail(`Unscoped or global grayscale filter in ${file}`)
        }
        if (selector.includes("svg") && selector.includes("data-preserve-color")) icons = true
        if (selector.includes("data-component=app-icon")) appIcons = true
      }
      if (active) {
        for (const v of [...shadowVars]) {
          if (props.has(v)) shadowVars.delete(v)
        }
      }
      for (const s of targets) {
        // CSS minification can collapse *::before and *::after to :before and :after.
        const all = /^(html\[data-theme=oc-2\] )?(\*|\*?::?(?:before|after))$/.exec(s)
        if (all && props.get("box-shadow") === "none!important") {
          if (!all[1]) fail(`Global shadow override in ${file}`)
          if (/^0(?:px)?!important$/.test(props.get("border-width")) && props.get("outline") === "none!important") {
            expected.delete(all[2].replace(/^\*?::?/, ":"))
          }
        }
        if (s !== "html[data-theme=oc-2]" && s !== "html[data-theme=oc-2][data-color-scheme=dark]") continue
        if (!props.has("--bg")) continue
        const mode = s.includes("data-color-scheme") ? "dark" : "light"
        const { bg, subtle, fgStrong, fg, secondary, muted } = palette[mode]
        const colors = { bg, "bg-subtle": subtle, "fg-strong": fgStrong, fg, "fg-secondary": secondary, "fg-muted": muted }
        for (const [key, color] of Object.entries(colors)) {
          if (hex(props.get("--" + key)) !== color) fail(`Incorrect ${mode} --${key} in ${file}`)
        }
        missing.delete(mode)
      }
    }
    if (!count) fail(`Empty stylesheet ${file}`)
  }
  if (missing.size) fail(`Missing stable web colors for ${[...missing].join(", ")}`)
  if (expected.size) fail(`Missing theme-scoped shadow, border or outline reset for ${[...expected].join(", ")}`)
  if (!icons) fail("Missing theme-scoped icon filter with color-preservation exception")
  if (!appIcons) fail("Missing theme-scoped grayscale filter for [data-component=\"app-icon\"]")
  if (shadowVars.size) fail(`Missing theme-scoped Shadow DOM monochrome custom properties: ${[...shadowVars].join(", ")}`)
}

function checkHelpers(read, fail) {
  const native = "macos/main.m"
  const preload = "packages/app/public/oc-theme-preload.js"
  for (const file of [native, preload, "packages/core/src/oauth/page.ts", "packages/app/index.html"]) {
    const source = read(file)
    if (chromatic(source)) fail(`Chromatic color in ${file}`)
    const colors = new Set([...source.matchAll(/#[\da-f]{3,8}\b/gi)].map(([v]) => hex(v)))
    // Cocoa supplies the startup ground through NSColor, checked below.
    if (file !== native && (!colors.has("#ffffff") || (file !== "packages/app/index.html" && !colors.has("#000000")))) {
      fail(`Missing startup or helper ground in ${file}`)
    }
    for (const [, key, value] of source.matchAll(/(?:^|[\s;{])([a-z-]+)\s*:\s*([^;}]+)/gi)) {
      if (decoration(key, value.trim())) fail(`Visible ${key} on helper screen in ${file}`)
    }
    if (file !== native) continue
    if (!/\.hasShadow\s*=\s*NO;/.test(source) || /\.hasShadow\s*=\s*(?!\s*NO;)/.test(source))
      fail("Native window shadow enabled")
    const grounds = new Set()
    for (const [, r, g, b, a] of source.matchAll(
      /colorWith\w*Red:\s*([.\d]+)\s+green:\s*([.\d]+)\s+blue:\s*([.\d]+)\s+alpha:\s*([.\d]+)/g,
    )) {
      if (+r !== +g || +g !== +b) fail("Chromatic native color")
      if (+a === 1) grounds.add(+r)
    }
    if (!grounds.has(0) || !grounds.has(1)) fail("Missing pure black or white native ground")
  }
}

export function auditColors({ root, cssFiles, allowMissingDist, fail, pass }) {
  const read = (file) => fs.readFileSync(path.resolve(root, file), "utf8")
  const problems = new Set()
  const report = (msg) => problems.add(msg)
  checkThemes(root, read, report)
  checkHelpers(read, report)
  checkStyles(["packages/app/src/index.css", "packages/app/src/composer/editor/editor.css", "packages/ui/src/styles/file-tree.css", "packages/app/src/shell/titlebar/tab-groups.css"], read, report)
  if (cssFiles.length)
    checkStyles(
      cssFiles.map((file) => path.relative(root, file)),
      read,
      report,
    )
  else if (!allowMissingDist || fs.existsSync(path.join(root, "packages/app/dist/_assets")))
    report("Missing compiled app stylesheets")
  for (const message of problems) fail(message)
  if (!problems.size)
    pass(`Verified default palettes, helper colors and scoped web rules (${cssFiles.length} compiled stylesheets)`)
}
