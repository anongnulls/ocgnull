import { expect, test } from "bun:test"
import { Media } from "../src/media.js"
import { isContextOverflowMessage } from "../src/provider-error.js"
import { Endpoint } from "../src/route/endpoint.js"

test("data URLs accept multiple parameters and require a final base64 marker", () => {
  const source = Media.parseDataUrl("data:image/png;charset=UTF-8;foo=bar;base64,AQID")?.source
  expect(source).toEqual({ type: "base64", data: "AQID", mediaType: "image/png" })
  expect(Media.parseDataUrl("data:image/png" + ";".repeat(20_000) + ",AQID")).toBeUndefined()
})

test("providers trim only trailing slashes", () => {
  const root = "https://example.test/" + "/".repeat(20_000) + "v1"
  expect(Endpoint.trimBaseUrl(root + "///")).toBe(root)
  expect(Endpoint.trimBaseUrl("///")).toBe("")
})

test("provider status messages require the whole no-body marker", () => {
  const start = "413" + "\t".repeat(20_000)
  expect(isContextOverflowMessage(start + "(no body)")).toBe(true)
  expect(isContextOverflowMessage(start + "status code (no body)")).toBe(true)
  expect(isContextOverflowMessage(start + "status")).toBe(false)
})
