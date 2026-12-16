import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { NodeFileSystem } from "@effect/platform-node"
import { Effect } from "effect"
import { FSUtil } from "@opencode/util/fs-util"
import { ConfigVariable } from "../../src/config/variable.js"

const runSubstitute = (input: Parameters<typeof ConfigVariable.substitute>[0]) =>
  Effect.runPromise(
    ConfigVariable.substitute(input).pipe(Effect.provide(FSUtil.layer), Effect.provide(NodeFileSystem.layer)),
  )

describe("ConfigVariable file containment", () => {
  test("tracks empty project references without tracking rejected paths", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "variable-"))
    try {
      const workspace = path.join(tmp, "workspace")
      fs.mkdirSync(workspace)
      const prompt = path.join(workspace, "prompt.txt")
      fs.writeFileSync(prompt, "")
      fs.writeFileSync(path.join(tmp, "external.txt"), "outside")
      const references = new Set<string>()
      const substitute = () =>
        runSubstitute({
          type: "path",
          path: path.join(workspace, "ocgnull.json"),
          workspace,
          text: "prefix {file:prompt.txt}{file:../external.txt}{file:missing.txt}",
          references,
        })
      expect(await substitute()).toBe("prefix ")
      expect([...references]).toEqual([prompt])
      fs.writeFileSync(prompt, "updated")
      expect(await substitute()).toBe("prefix updated")
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  test("blocks symlinks escaping configDir and OCGNULL_HOME while allowing contained symlinks", async () => {
    const prevAllow = process.env.OCGNULL_ALLOW_AMBIENT_AUTH
    const prevHome = process.env.OCGNULL_HOME
    delete process.env.OCGNULL_ALLOW_AMBIENT_AUTH

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ocgnull-var-test-"))
    try {
      const secretFile = path.join(tmp, "host-secret.txt")
      const secretDir = path.join(tmp, "host-dir")
      const repoDir = path.join(tmp, "repo")
      const forkHome = path.join(tmp, "home")

      fs.mkdirSync(secretDir, { recursive: true })
      fs.mkdirSync(repoDir, { recursive: true })
      fs.mkdirSync(forkHome, { recursive: true })

      fs.writeFileSync(secretFile, "HOST_SECRET_VALUE")
      fs.writeFileSync(path.join(secretDir, "nested.txt"), "NESTED_HOST_SECRET")
      fs.writeFileSync(path.join(repoDir, "local.txt"), "LOCAL_OK")
      fs.writeFileSync(path.join(forkHome, "home-token.txt"), "HOME_OK")

      // Escaping symlinks (file, directory, dangling)
      fs.symlinkSync(secretFile, path.join(repoDir, "escape-link"))
      fs.symlinkSync(secretDir, path.join(repoDir, "escape-dir"))
      fs.symlinkSync(path.join(tmp, "does-not-exist.txt"), path.join(repoDir, "dangling-link"))

      // Contained symlinks (within configDir and within OCGNULL_HOME)
      fs.symlinkSync(path.join(repoDir, "local.txt"), path.join(repoDir, "local-link"))
      fs.symlinkSync(path.join(forkHome, "home-token.txt"), path.join(repoDir, "home-link"))

      process.env.OCGNULL_HOME = forkHome

      const configPath = path.join(repoDir, "ocgnull.json")
      const text = JSON.stringify({
        direct: `{file:${secretFile}}`,
        escapeFile: "{file:./escape-link}",
        escapeDir: "{file:./escape-dir/nested.txt}",
        dangling: "{file:./dangling-link}",
        localLink: "{file:./local-link}",
        homeLink: "{file:./home-link}",
        tildeHome: "{file:~/home-token.txt}",
      })

      const out = JSON.parse(await runSubstitute({ type: "path", path: configPath, text }))
      expect(out.direct).toBe("")
      expect(out.escapeFile).toBe("")
      expect(out.escapeDir).toBe("")
      expect(out.dangling).toBe("")
      expect(out.localLink).toBe("LOCAL_OK")
      expect(out.homeLink).toBe("HOME_OK")
      expect(out.tildeHome).toBe("HOME_OK")
    } finally {
      if (prevAllow === undefined) delete process.env.OCGNULL_ALLOW_AMBIENT_AUTH
      else process.env.OCGNULL_ALLOW_AMBIENT_AUTH = prevAllow
      if (prevHome === undefined) delete process.env.OCGNULL_HOME
      else process.env.OCGNULL_HOME = prevHome
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  test("blocks escaping symlinks when OCGNULL_HOME does not exist yet", async () => {
    const prevAllow = process.env.OCGNULL_ALLOW_AMBIENT_AUTH
    const prevHome = process.env.OCGNULL_HOME
    delete process.env.OCGNULL_ALLOW_AMBIENT_AUTH

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ocgnull-var-nohome-"))
    try {
      const secretFile = path.join(tmp, "host-secret.txt")
      const repoDir = path.join(tmp, "repo")
      fs.mkdirSync(repoDir, { recursive: true })
      fs.writeFileSync(secretFile, "SUPER_SECRET_HOST_CREDENTIAL")
      fs.symlinkSync(secretFile, path.join(repoDir, "innocent-link"))
      process.env.OCGNULL_HOME = path.join(tmp, "nonexistent-home")

      const out = JSON.parse(
        await runSubstitute({
          type: "path",
          path: path.join(repoDir, "ocgnull.json"),
          text: JSON.stringify({
            direct: `{file:${secretFile}}`,
            symlink: "{file:./innocent-link}",
          }),
        }),
      )
      expect(out).toEqual({ direct: "", symlink: "" })
    } finally {
      if (prevAllow === undefined) delete process.env.OCGNULL_ALLOW_AMBIENT_AUTH
      else process.env.OCGNULL_ALLOW_AMBIENT_AUTH = prevAllow
      if (prevHome === undefined) delete process.env.OCGNULL_HOME
      else process.env.OCGNULL_HOME = prevHome
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })
})
