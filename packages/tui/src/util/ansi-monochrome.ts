import {
  CliRenderer,
  createCliRenderer,
  ImageRenderable,
  VideoRenderable,
  type CliRendererConfig,
  type OptimizedBuffer,
  type Renderable,
} from "@opentui/core"

export type MonochromeMode = "dark" | "light"

type Rgb = readonly [number, number, number]

const ANSI16_RGB: readonly Rgb[] = [
  [0, 0, 0],
  [205, 49, 49],
  [13, 188, 121],
  [229, 229, 16],
  [36, 114, 200],
  [188, 63, 188],
  [17, 168, 205],
  [229, 229, 229],
  [102, 102, 102],
  [241, 76, 76],
  [35, 209, 139],
  [245, 245, 67],
  [59, 142, 234],
  [214, 112, 214],
  [41, 184, 219],
  [255, 255, 255],
]

const CUBE_LEVELS = [0, 95, 135, 175, 215, 255] as const

function ansi256ToRgb(index: number): Rgb {
  const clamped = Math.max(0, Math.min(255, index | 0))
  if (clamped < 16) return ANSI16_RGB[clamped]!
  if (clamped < 232) {
    const offset = clamped - 16
    const r = CUBE_LEVELS[Math.floor(offset / 36)]!
    const g = CUBE_LEVELS[Math.floor((offset % 36) / 6)]!
    const b = CUBE_LEVELS[offset % 6]!
    return [r, g, b]
  }
  const gray = 8 + (clamped - 232) * 10
  return [gray, gray, gray]
}

function luminance(r: number, g: number, b: number): number {
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255
}

export function mapRgbToMonochrome(r: number, g: number, b: number, role: "fg" | "bg", mode: MonochromeMode): number {
  const l = luminance(Math.max(0, Math.min(255, r)), Math.max(0, Math.min(255, g)), Math.max(0, Math.min(255, b)))
  if (role === "bg") return mode === "dark" ? (l <= 0.05 ? 0 : 13) : (l >= 0.95 ? 255 : 245)
  if (mode === "dark") return l >= 0.78 ? 255 : l >= 0.45 ? 235 : l >= 0.2 ? 176 : 120
  return l <= 0.18 ? 0 : l <= 0.55 ? 20 : l <= 0.8 ? 82 : 115
}

function trueColorSgr(prefix: 38 | 48 | 58, gray: number): string {
  return `${prefix};2;${gray};${gray};${gray}`
}

function parseColonColor(parts: number[], prefix: 38 | 48 | 58, mode: MonochromeMode): string | undefined {
  const kind = parts[1]
  if (kind === 5 && parts.length >= 3) {
    const [r, g, b] = ansi256ToRgb(parts[2]!)
    return trueColorSgr(prefix, mapRgbToMonochrome(r, g, b, prefix === 48 ? "bg" : "fg", mode))
  }
  if (kind === 2) {
    // Handle both 38:2:r:g:b and 38:2::r:g:b
    const offset = parts.length >= 6 ? 3 : 2
    if (parts.length >= offset + 3) {
      const r = parts[offset] ?? 0
      const g = parts[offset + 1] ?? 0
      const b = parts[offset + 2] ?? 0
      return trueColorSgr(prefix, mapRgbToMonochrome(r, g, b, prefix === 48 ? "bg" : "fg", mode))
    }
  }
  return undefined
}

export function remapSgrParams(params: string, mode: MonochromeMode): string {
  if (!params) return ""
  const tokens = params.split(";")
  const out: string[] = []

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!
    if (token.includes(":")) {
      const sub = token.split(":").map((part) => (part === "" ? 0 : Number.parseInt(part, 10)))
      if ((sub[0] === 38 || sub[0] === 48 || sub[0] === 58) && !Number.isNaN(sub[1] ?? Number.NaN)) {
        const mapped = parseColonColor(sub, sub[0], mode)
        if (mapped) {
          out.push(mapped)
          continue
        }
      }
      out.push(token)
      continue
    }

    const code = token === "" ? 0 : Number.parseInt(token, 10)
    if (Number.isNaN(code)) {
      out.push(token)
      continue
    }

    if (code >= 30 && code <= 37) {
      const [r, g, b] = ANSI16_RGB[code - 30]!
      out.push(trueColorSgr(38, mapRgbToMonochrome(r, g, b, "fg", mode)))
      continue
    }
    if (code >= 90 && code <= 97) {
      const [r, g, b] = ANSI16_RGB[8 + (code - 90)]!
      out.push(trueColorSgr(38, mapRgbToMonochrome(r, g, b, "fg", mode)))
      continue
    }
    if (code >= 40 && code <= 47) {
      const [r, g, b] = ANSI16_RGB[code - 40]!
      out.push(trueColorSgr(48, mapRgbToMonochrome(r, g, b, "bg", mode)))
      continue
    }
    if (code >= 100 && code <= 107) {
      const [r, g, b] = ANSI16_RGB[8 + (code - 100)]!
      out.push(trueColorSgr(48, mapRgbToMonochrome(r, g, b, "bg", mode)))
      continue
    }

    if ((code === 38 || code === 48 || code === 58) && i + 1 < tokens.length) {
      const role: "fg" | "bg" = code === 48 ? "bg" : "fg"
      const modeCode = Number.parseInt(tokens[i + 1] ?? "", 10)
      if (modeCode === 5 && i + 2 < tokens.length) {
        const idx = Number.parseInt(tokens[i + 2] ?? "0", 10)
        const [r, g, b] = ansi256ToRgb(Number.isNaN(idx) ? 0 : idx)
        out.push(trueColorSgr(code, mapRgbToMonochrome(r, g, b, role, mode)))
        i += 2
        continue
      }
      if (modeCode === 2 && i + 4 < tokens.length) {
        const r = Number.parseInt(tokens[i + 2] ?? "0", 10) || 0
        const g = Number.parseInt(tokens[i + 3] ?? "0", 10) || 0
        const b = Number.parseInt(tokens[i + 4] ?? "0", 10) || 0
        out.push(trueColorSgr(code, mapRgbToMonochrome(r, g, b, role, mode)))
        i += 4
        continue
      }
    }

    out.push(token)
  }

  return out.join(";")
}

const SGR_REGEX = /\x1b\[([0-9:;]*)m/g

/**
 * Remaps child-tool ANSI SGR color sequences into the neutral grayscale
 * palette when `enabled` is true. Preserves non-color attributes
 * (reset, bold, dim, italic, underline, inverse, strikethrough).
 */
export function remapChildAnsi(text: string, mode: MonochromeMode, enabled = true): string {
  if (!enabled || !text.includes("\x1b[")) return text
  return text.replace(SGR_REGEX, (_, params: string) => `\x1b[${remapSgrParams(params, mode)}m`)
}

/**
 * Stateful streaming wrapper for PTY byte chunks so split CSI SGR sequences
 * across read boundaries are remapped cleanly without corrupting UTF-8 or
 * incomplete escape sequences.
 */
export class AnsiMonochromeRemapper {
  private carry = ""


  process(chunk: Uint8Array, mode: MonochromeMode, enabled = true): Uint8Array {
    if (!enabled) {
      if (!this.carry) return chunk
      const flushed = this.carry
      this.carry = ""
      return Buffer.concat([Buffer.from(flushed, "latin1"), chunk])
    }

    // Escape sequences are ASCII. Use a one-to-one byte mapping so arbitrary
    // PTY data survives chunk boundaries and mid-stream theme changes.
    const decoded = this.carry + Buffer.from(chunk).toString("latin1")
    this.carry = ""
    if (!decoded) return new Uint8Array(0)

    // Hold back an incomplete trailing ESC or CSI SGR prefix across chunk boundaries.
    const lastEsc = decoded.lastIndexOf("\x1b")
    let ready = decoded
    if (lastEsc !== -1) {
      const tail = decoded.slice(lastEsc)
      if (tail === "\x1b" || /^\x1b\[[0-9:;]*$/.test(tail)) {
        ready = decoded.slice(0, lastEsc)
        this.carry = tail
      }
    }

    if (!ready) return new Uint8Array(0)
    return Buffer.from(remapChildAnsi(ready, mode, true), "latin1")
  }

  flush(mode: MonochromeMode, enabled = true): Uint8Array {
    const rest = this.carry
    this.carry = ""
    if (!rest) return new Uint8Array(0)
    return Buffer.from(remapChildAnsi(rest, mode, enabled), "latin1")
  }
}

type Rectangle = { x: number; y: number; width: number; height: number }

// Only transform the final frame. Retained terminal cells and styled text
// must still have their original colors when another theme is chosen.
export function renderMonochrome(
  buffer: OptimizedBuffer,
  mode: MonochromeMode,
  renderer?: CliRenderer,
  preview?: Rectangle,
) {
  const media: Rectangle[] = preview ? [preview] : []
  const visit = (node: Renderable) => {
    if (!node.visible) return
    if (node instanceof ImageRenderable || node instanceof VideoRenderable) {
      media.push({ x: node.x, y: node.y, width: node.width, height: node.height })
      return
    }
    for (const child of node.getChildren()) visit(child)
  }
  if (renderer) visit(renderer.root)

  const dark = mode === "dark"
  const ground = dark ? 0 : 255
  const subtle = dark ? 13 : 245
  const peak = 255 - ground
  const body = dark ? 235 : 20
  const secondary = dark ? 176 : 82
  const muted = dark ? 120 : 115
  // The upper bytes carry indexed/default color intent. Assigning all
  // four channels replaces it with an opaque 24-bit RGB color.
  const explicit = (plane: Uint16Array, i: number) =>
    plane[i + 3] === 255 && (plane[i] | plane[i + 1] | plane[i + 2]) <= 255
  const neutral = (plane: Uint16Array, i: number) =>
    plane[i] === plane[i+1] && plane[i] === plane[i+2]
  const paint = (plane: Uint16Array, i: number, level: number) => {
    plane[i] = plane[i + 1] = plane[i + 2] = level
    plane[i + 3] = 255
  }
  buffer.withBuffers(({ width, height, fg, bg, char }) => {
    for (let y = 0; y < height; y++) {
      const row = media.filter((area) => y >= area.y && y < area.y + area.height)
      for (let x = 0; x < width; x++) {
        if (row.length && row.some((area) => x >= area.x && x < area.x + area.width)) continue
        const cell = y * width + x
        const i = cell * 4
        const fill = !explicit(bg, i) || (!renderer && !neutral(bg, i)) ? ground
          : bg[i] === peak && bg[i+1] === peak && bg[i+2] === peak ? peak
          : mapRgbToMonochrome(bg[i], bg[i+1], bg[i+2], "bg", mode)
        let ink = body
        if (fill === peak) ink = ground
        else if (char[cell] > 32 && explicit(fg, i) && (renderer || neutral(fg, i))) {
          const value = fg[i]
          ink = neutral(fg, i) &&
            (value === body || value === secondary || value === muted || value === peak)
            ? value : mapRgbToMonochrome(value, fg[i+1], fg[i+2], "fg", mode)
          if (fill === subtle && ink === muted) ink = secondary
        }
        paint(fg, i, ink)
        paint(bg, i, fill)
      }
    }
  })
}

// OpenTUI can commit an empty frame during terminal setup, before the
// application or Mini has installed the active theme's frame processor.
export function startupCanvas(theme?: { name?: string; mode?: string }) {
  const enabled = !theme?.name || theme.name === "ocgnull"
  const fixed = theme?.mode === "dark" || theme?.mode === "light" ? theme.mode : undefined
  let appearance: (() => MonochromeMode | null) | undefined
  const paint = (buffer: OptimizedBuffer) => renderMonochrome(buffer, fixed ?? appearance?.() ?? "dark")
  return {
    postProcessFns: enabled ? [paint] : [],
    async open(options: CliRendererConfig) {
      if (!enabled) return createCliRenderer(options)
      // setupTerminal may schedule a frame before createCliRenderer returns.
      // Register the frame callback before setup so the first blank frame
      // uses the terminal's reported appearance, including in a light shell.
      if (process.argv.includes("--delay-start")) await new Promise((resolve) => setTimeout(resolve, 5000))
      const stdout = options.stdout ?? process.stdout
      const renderer = new CliRenderer(
        options.stdin ?? process.stdin,
        stdout,
        stdout.columns || options.width || 80,
        stdout.rows || options.height || 24,
        { ...options, postProcessFns: [...(options.postProcessFns ?? []), paint] },
      )
      appearance = () => renderer.themeMode
      const firstFrame = async () => {
        renderer.removeFrameCallback(firstFrame)
        if (!fixed) await renderer.waitForThemeMode(300)
      }
      renderer.setFrameCallback(firstFrame)
      try {
        await renderer.setupTerminal()
        return renderer
      } catch (error) {
        renderer.destroy()
        await renderer.closed.catch(() => {})
        throw error
      }
    },
    follow(read: () => MonochromeMode | null) {
      appearance = read
    },
    release(renderer: CliRenderer) {
      if (enabled) renderer.removePostProcessFn(paint)
    },
  }
}
