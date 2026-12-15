import { describe, expect, test } from "bun:test"
import { linkSegments } from "./link-segments"

describe("linkSegments", () => {
  test("keeps punctuation inside links and trims runs at the end", () => {
    const href = "https://example.test/a" + "!".repeat(20_000) + "b"
    expect(linkSegments(href + "!).")).toEqual([{ text: href, href }, { text: "!)." }])
  })

  test("marks URLs in shell output", () => {
    expect(linkSegments("Created https://github.com/anomalyco/opencode/pull/57302\n")).toEqual([
      { text: "Created " },
      {
        text: "https://github.com/anomalyco/opencode/pull/57302",
        href: "https://github.com/anomalyco/opencode/pull/57302",
      },
      { text: "\n" },
    ])
  })

  test("leaves trailing punctuation outside the link", () => {
    expect(linkSegments("(see https://example.com/a).")).toEqual([
      { text: "(see " },
      { text: "https://example.com/a", href: "https://example.com/a" },
      { text: ")." },
    ])
  })

  test("returns text without URLs as one run", () => {
    expect(linkSegments("no links here")).toEqual([{ text: "no links here" }])
    expect(linkSegments("")).toEqual([])
  })
})
