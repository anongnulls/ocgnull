import { expect, test } from "bun:test"
import { comparePage, compareParentOrigin } from "./compare-page"

const configured = "http://127.0.0.1:6100/lab/"

test("comparison links select the exact configured lab", () => {
  expect(comparePage(configured, undefined)).toBeUndefined()
  expect(comparePage(null, configured)).toBeUndefined()
  expect(comparePage(configured.slice(0, -1), configured)?.href).toBe(configured)
  for (const address of [
    "https://127.0.0.1:6100/lab/",
    "http://127.0.0.1:6101/lab/",
    "http://127.0.0.1:6100/other",
    "http://user@127.0.0.1:6100/lab/",
    "http://example.test/",
    "//example.test/",
    configured + "?session=test",
    configured + "#fragment",
  ]) {
    expect(comparePage(address, configured)).toBeUndefined()
  }
})

test("invalid or active schemes are rejected even in configuration", () => {
  for (const address of ["", "invalid", "javascript:void(0)", "data:text/plain,test", "file:///test"]) {
    expect(comparePage(address, address)).toBeUndefined()
  }
})

test("renderer handshakes use the local parent or the configured peer without a referrer", () => {
  const local = "http://127.0.0.1:6200"
  const remote = {
    get origin(): string {
      throw new DOMException("Cross-origin parent", "SecurityError")
    },
  }
  expect(compareParentOrigin(configured, local, { origin: local })).toBe(local)
  expect(compareParentOrigin(configured, local, remote)).toBe("http://127.0.0.1:6100")
  expect(compareParentOrigin(undefined, local, remote)).toBe(local)
  expect(compareParentOrigin("javascript:void(0)", local, remote)).toBe(local)
})
