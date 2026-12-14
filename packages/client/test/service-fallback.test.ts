import { afterEach, beforeEach, expect, test } from "bun:test"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { fallback } from "../src/service-probe"

const keys = ["XDG_STATE_HOME", "OPENCODE_TEST_HOME", "OCGNULL_TEST_HOME", "OCGNULL_HOME"]
const saved = new Map<string, string | undefined>()

beforeEach(() => {
  for (const key of keys) {
    saved.set(key, process.env[key])
    delete process.env[key]
  }
})

afterEach(() => {
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

test("an unset XDG_STATE_HOME resolves under the home state directory", () => {
  delete process.env["XDG_STATE_HOME"]
  expect(fallback()).toBe(join(homedir(), ".ocgnull", "state", "service.json"))
})

test("an empty XDG_STATE_HOME resolves like an unset one", () => {
  process.env["XDG_STATE_HOME"] = ""
  expect(fallback()).toBe(join(homedir(), ".ocgnull", "state", "service.json"))
})

test("an absolute XDG_STATE_HOME does not redirect service discovery", () => {
  process.env["XDG_STATE_HOME"] = join(homedir(), "other-state")
  expect(fallback()).toBe(join(homedir(), ".ocgnull", "state", "service.json"))
})

test("neither test-home variable can redirect an empty profile override", () => {
  process.env["OCGNULL_HOME"] = ""
  process.env["OCGNULL_TEST_HOME"] = join(homedir(), "other-profile")
  process.env["OPENCODE_TEST_HOME"] = join(homedir(), "legacy-profile")
  expect(fallback()).toBe(join(homedir(), ".ocgnull", "state", "service.json"))
})

test.each([join(homedir(), "profile"), "./relative-profile"])("the active profile owns the registration: %s", (root) => {
  process.env["XDG_STATE_HOME"] = join(homedir(), "other-state")
  process.env["OPENCODE_TEST_HOME"] = join(homedir(), "legacy-profile")
  process.env["OCGNULL_TEST_HOME"] = join(homedir(), "other-profile")
  process.env["OCGNULL_HOME"] = root
  expect(fallback()).toBe(resolve(root, "state", "service.json"))
})
