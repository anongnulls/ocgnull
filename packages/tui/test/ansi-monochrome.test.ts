import { describe, expect, test } from "bun:test"
import { EmbeddedTerminalRenderable, ImageRenderable, NativeImage, OptimizedBuffer, RGBA } from "@opentui/core"
import { createTestRenderer } from "@opentui/core/testing"
import { AnsiMonochromeRemapper, remapChildAnsi, renderMonochrome, startupCanvas } from "../src/util/ansi-monochrome"

describe("ansi-monochrome", () => {
  test.each(["dark", "light"] as const)("paints the blank startup frame in %s until theme handoff", async (mode) => {
    const startup = startupCanvas()
    startup.follow(() => mode)
    await using setup = await createTestRenderer({
      width: 20,
      height: 4,
      remote: true,
      postProcessFns: startup.postProcessFns,
    })
    const { renderer } = setup
    renderer.requestRender()
    await setup.flush()
    const rows = setup.captureSpans().lines
    expect(rows.length).toBe(4)
    for (const row of rows) {
      expect(row.spans.length).toBeGreaterThan(0)
      for (const span of row.spans) {
        expectNeutral(span.fg, span.bg, mode)
        expect(span.bg.toInts()[0]).toBe(mode === "light" ? 255 : 0)
      }
    }
    startup.release(renderer)
    renderer.setBackgroundColor("#123456")
    renderer.requestRender()
    await setup.flush()
    expect(setup.captureSpans().lines[0]!.spans[0]!.bg.toInts()).toEqual([18, 52, 86, 255])
  })

  test("does not override a named startup palette", () => {
    expect(startupCanvas({ name: "gruvbox" }).postProcessFns).toEqual([])
    expect(startupCanvas({ name: "system" }).postProcessFns).toEqual([])
  })

  test("remaps 16-color, 256-color, and 24-bit RGB SGR into pure R==G==B grayscale in dark mode", () => {
    const input = "\x1b[1;31mRED\x1b[0m \x1b[38;5;39mBLUE\x1b[0m \x1b[38;2;40;210;90;48;2;20;30;40mRGB\x1b[0m"
    const output = remapChildAnsi(input, "dark", true)

    expect(output).toContain("\x1b[1;38;2;176;176;176mRED\x1b[0m")
    expect(output).toContain("\x1b[38;2;235;235;235mBLUE\x1b[0m")
    expect(output).toContain("\x1b[38;2;235;235;235;48;2;13;13;13mRGB\x1b[0m")

    const sgrColors = [...output.matchAll(/(38|48);2;(\d+);(\d+);(\d+)/g)]
    expect(sgrColors.length).toBeGreaterThan(0)
    for (const match of sgrColors) {
      expect(match[2]).toBe(match[3])
      expect(match[3]).toBe(match[4])
    }
  })

  test("remaps colors cleanly for light mode and passes through unchanged when disabled", () => {
    const input = "\x1b[31mERR\x1b[0m \x1b[48;2;255;255;255mBG\x1b[0m"
    const light = remapChildAnsi(input, "light", true)
    expect(light).toContain("\x1b[38;2;20;20;20mERR\x1b[0m")
    expect(light).toContain("\x1b[48;2;255;255;255mBG\x1b[0m")
    expect(remapChildAnsi(input, "dark", false)).toBe(input)
  })

  test("handles split CSI SGR sequences across streaming PTY chunks", () => {
    const remapper = new AnsiMonochromeRemapper()
    const part1 = Buffer.from("hello \x1b[38;2;255;0;", "utf8")
    const part2 = Buffer.from("0mworld\x1b[0m", "utf8")

    const out1 = Buffer.from(remapper.process(part1, "dark", true)).toString("utf8")
    const out2 = Buffer.from(remapper.process(part2, "dark", true)).toString("utf8")
    const out3 = Buffer.from(remapper.flush("dark", true)).toString("utf8")

    expect(out1 + out2 + out3).toBe("hello \x1b[38;2;176;176;176mworld\x1b[0m")
  })

  test("preserves split multibyte text and binary bytes across theme changes", () => {
    const remapper = new AnsiMonochromeRemapper()
    const text = Buffer.from("abc界🙂")
    const rest = Buffer.from([255, 0, 0x1b])
    const bytes = Buffer.concat([
      remapper.process(text.subarray(0, 4), "dark"),
      remapper.process(text.subarray(4, 8), "light", false),
      remapper.process(text.subarray(8), "light"),
      remapper.process(rest, "dark"),
      remapper.flush("dark"),
    ])
    expect(bytes).toEqual(Buffer.concat([text, rest]))
  })

  test("maps underline colors and extremes without leaking indexed colors or losing contrast", () => {
    expect(remapChildAnsi("\x1b[4:3;58:2::255:0:0;30;47mtext", "dark")).toBe(
      "\x1b[4:3;58;2;176;176;176;38;2;120;120;120;48;2;13;13;13mtext",
    )
    expect(remapChildAnsi("\x1b[58;5;1;97;40mtext", "light")).toBe(
      "\x1b[58;2;20;20;20;38;2;115;115;115;48;2;245;245;245mtext",
    )
  })

  test("repaints retained PTY colors on theme changes while keeping glyphs, styles and image pixels", async () => {
    await using setup = await createTestRenderer({ width: 20, height: 2, remote: true })
    const { renderer } = setup
    const terminal = new EmbeddedTerminalRenderable(renderer, { width: 16, height: 2 })
    const image = NativeImage.fromRgba(Uint8Array.from([0, 255, 255, 255]), 1, 1)
    try {
      const preview = new ImageRenderable(renderer, {
        source: image,
        position: "absolute",
        left: 16,
        width: 4,
        height: 2,
        fit: "fill",
        protocol: "blocks",
      })
      renderer.root.add(terminal)
      renderer.root.add(preview)
      await preview.loadPromise
      terminal.write("\x1bc\x1b[1;38;2;255;0;0mR\x1b[0m")
      terminal.write("\x1b[38;5;")
      terminal.write("39m界\x1b[0m\x1b[32mG\x1b[0m")
      await setup.flush()
      const spans = () => setup.captureSpans().lines[0]!.spans
      const original = spans()
      const text = setup.captureCharFrame()
      expect(text).toContain("R界G")
      expect(original[0]!.fg.toInts()).toEqual([255, 0, 0, 255])
      const previewColor: [number, number, number, number] = [0, 255, 255, 255]
      expect(original.at(-1)!.fg.toInts()).toEqual(previewColor)
      for (const mode of ["dark", "light"] as const) {
        const paint = (buffer: OptimizedBuffer) => renderMonochrome(buffer, mode, renderer)
        renderer.addPostProcessFn(paint)
        renderer.requestRender()
        await setup.flush()
        const painted = spans()
        expect(setup.captureCharFrame()).toBe(text)
        expect(painted[0]!.attributes).toBe(original[0]!.attributes)
        expect(painted.at(-1)!.fg.toInts()).toEqual(previewColor)
        for (const span of painted.slice(0, -1)) {
          expectNeutral(span.fg, span.bg, mode)
        }
        renderer.removePostProcessFn(paint)
        renderer.requestRender()
        await setup.flush()
        expect(spans()).toEqual(original)
      }
    } finally {
      image.dispose()
    }
  })

  test.each(["dark", "light"] as const)("resolves default, indexed, inverted and transparent cells in %s", async (mode) => {
    await using setup = await createTestRenderer({ width: 4, height: 1, remote: true })
    const buffer = OptimizedBuffer.create(4, 1, "unicode", { owner: setup.renderer.nativeScene })
    try {
      const ground = mode === "dark" ? 0 : 255
      const peak = 255 - ground
      const body = mode === "dark" ? 235 : 20
      const gray = (n: number) => RGBA.fromInts(n, n, n)
      buffer.setCell(0, 0, "a", RGBA.defaultForeground("#ed0123"), RGBA.defaultBackground("#9afefa"))
      buffer.setCell(1, 0, "b", RGBA.fromIndex(10), RGBA.fromIndex(4))
      buffer.setCell(2, 0, "c", gray(ground), gray(peak))
      buffer.setCell(3, 0, "d", RGBA.fromInts(200, 80, 90, 0), RGBA.fromInts(20, 200, 90, 0))
      renderMonochrome(buffer, mode)
      buffer.withBuffers(({ fg, bg }) => {
        for (let offset = 0; offset < 16; offset += 4) {
          const ink = RGBA.fromArray(fg.subarray(offset, offset + 4))
          const fill = RGBA.fromArray(bg.subarray(offset, offset + 4))
          expectNeutral(ink, fill, mode)
          if (offset === 4) continue
          expect(fill.toInts()[0]).toBe(offset === 8 ? peak : ground)
          expect(ink.toInts()[0]).toBe(offset === 8 ? ground : body)
        }
      })
    } finally {
      buffer.destroy()
    }
  })
})

function expectNeutral(fg: RGBA, bg: RGBA, mode: "light" | "dark") {
  const ramp = mode === "dark" ? [0, 13, 120, 176, 235, 255] : [0, 20, 82, 115, 245, 255]
  for (const color of [fg, bg]) {
    const [value] = color.toInts()
    expect(color.intent).toBe("rgb")
    expect(color.toInts()).toEqual([value, value, value, 255])
    expect(ramp).toContain(value)
  }
  const luminance = (v: number) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
  const a = luminance(fg.r)
  const b = luminance(bg.r)
  expect((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)).toBeGreaterThanOrEqual(4.5)
}
