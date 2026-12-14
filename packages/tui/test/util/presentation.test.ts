import { expect, test } from "bun:test"
import { epilogue } from "../../src/util/presentation"

const rows = (text: string | undefined) =>
  Bun.stripANSI(text ?? "")
    .split("\n")
    .filter((line) => line.trim())

test("prints nothing without a session or update", () => {
  expect(epilogue({})).toBeUndefined()
})

test("formats session continuation summary", () => {
  expect(rows(epilogue({ session: { title: "A session", sessionID: "ses_123" } }))).toEqual([
    "  Session   A session",
    "  Continue  ocgnull -s ses_123",
  ])
})

test("tells the user to start ocgnull again after an update", () => {
  expect(rows(epilogue({ updatedVersion: "2.0.0" }))).toEqual(["  Run ocgnull to use 2.0.0"])
})

test("keeps the session continuation after an update", () => {
  expect(rows(epilogue({ session: { title: "A session", sessionID: "ses_123" }, updatedVersion: "2.0.0" }))).toEqual([
    "  Run ocgnull to use 2.0.0",
    "  Session   A session",
    "  Continue  ocgnull -s ses_123",
  ])
})

test("keeps the standard shell formatting for other themes", () => {
  const session = { title: "Work", sessionID: "ses_123" }
  expect(epilogue({ session, updatedVersion: "2.0.0" })).toBe(
    [
      "",
      "  \x1b[90mRun \x1b[0m\x1b[1mocgnull\x1b[0m\x1b[90m to use \x1b[0m\x1b[1m2.0.0\x1b[0m",
      "",
      "  \x1b[90mSession   \x1b[0m\x1b[1mWork\x1b[0m",
      "  \x1b[90mContinue  \x1b[0m\x1b[1mocgnull -s ses_123\x1b[0m",
      "",
    ].join("\n"),
  )
})

for (const monochrome of ["dark", "light"] as const) {
  test(`paints the ${monochrome} summary without changing shell defaults`, () => {
    const session = { title: "\x1b[31mWork\x1b[0m", sessionID: "ses_123" }
    const label = monochrome === "dark" ? "\x1b[38;2;176;176;176;48;2;0;0;0m" : "\x1b[38;2;82;82;82;48;2;255;255;255m"
    const peak = monochrome === "dark" ? "\x1b[38;2;255;255;255;48;2;0;0;0m" : "\x1b[38;2;0;0;0;48;2;255;255;255m"
    const value = "\x1b[0m\x1b[1m" + peak
    expect(epilogue({ monochrome })).toBeUndefined()
    expect(epilogue({ session, updatedVersion: "2.0.0", monochrome })).toBe(
      [
        "",
        `${label}  Run ${value}ocgnull\x1b[0m${label} to use ${value}2.0.0\x1b[0m`,
        "",
        `${label}  Session   ${value}Work\x1b[0m`,
        `${label}  Continue  ${value}ocgnull -s ses_123\x1b[0m`,
        "",
      ].join("\n"),
    )
  })
}
