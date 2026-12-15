import { expect, test } from "bun:test"
import { parseInlines } from "../src/index"
import { normalizeHtml, patchmark } from "./fuzz"

test("comment closers end block and inline HTML before subsequent Markdown", () => {
  for (const end of ["-->", "--!>"]) {
    const comment = "<!-- note " + end
    expect(patchmark(comment + "\n\n**bold**", true)).toContain("<p><strong>bold</strong></p>")
    expect(parseInlines(comment + " foo")[0]).toEqual({ type: "html_inline", raw: comment })
  }
})

test("headings, breaks and malformed table delimiters keep their text after long gaps", () => {
  const gap = " ".repeat(20_000)
  expect(patchmark("# title" + gap + "###", true)).toBe("<h1>title</h1>\n")
  expect(patchmark("# title" + gap + "x", true)).toContain("title" + gap + "x")
  expect(patchmark("a" + gap + "b  \nc", true)).toContain("b<br />\nc")
  expect(patchmark("title\n-" + gap + "x", true)).not.toContain("<table>")
  expect(normalizeHtml("<input " + gap + 'type="checkbox" checked />')).toBe('<input checked type="checkbox">')
  expect(normalizeHtml("<input " + gap + "x")).toBe("<input " + gap + "x")
})

test("link destinations respect escaped brackets and leave unterminated links as text", () => {
  expect(patchmark("[a](<b\\<c\\>d>)", false)).toContain('href="b%3Cc%3Ed"')
  expect(patchmark("[a](<" + "\\<".repeat(10_000), false)).not.toContain("<a ")
})

test("unclosed math does not rescan the same line or affect the next line", () => {
  const nodes = parseInlines("\\(".repeat(20_000) + "\n\\( x \\\\) y \\)")
  expect(nodes.at(-1)).toEqual({ type: "math", source: "x \\\\) y", delimiter: "paren", display: false })
  expect(parseInlines("\\(z\\)")[0]).toMatchObject({ type: "math", source: "z" })
})
