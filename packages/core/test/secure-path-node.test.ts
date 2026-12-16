import { expect, test } from "bun:test"
import path from "node:path"

// As in the sqlite bundle tests, exercise the platform-independent import
// conditions outside Windows, where Bun.build inside bun test can panic.
test.skipIf(process.platform === "win32")("Node file operations bundle the Node FFI bridge", async () => {
  const result = await Bun.build({
    entrypoints: [path.join(import.meta.dir, "../src/environment/secure-path.ts")],
    target: "node",
    conditions: ["node"],
    external: ["bun:ffi"],
  })
  const bundle = await result.outputs[0].text()
  expect(bundle).toContain("node:ffi")
  expect(bundle).not.toContain("bun:ffi")
  expect(bundle).toContain("mkdirat")
  expect(bundle).toContain("CreateFileW")
})
