import { describe, expect, test } from "bun:test"
import * as NodeChildProcess from "node:child_process"
import * as NodeFS from "node:fs"
import * as NodeOS from "node:os"
import * as NodePath from "node:path"
import {
  ensureIsolatedMacOsKeychainSync,
  invalidateIsolatedMacOsKeychainCache,
  resetIsolatedMacOsKeychainCache,
  resolveIsolatedMacOsKeychainPaths,
} from "../src/isolated-macos-keychain.js"

const darwinTest = process.platform === "darwin" ? test : test.skip

describe("isolated-macos-keychain", () => {
  test("no-ops on non-darwin targets, missing dirs, control chars, case-varied system roots, and real host HOME", () => {
    const tmp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "isolated-kc-guards-"))
    try {
      expect(ensureIsolatedMacOsKeychainSync(tmp, { platform: "linux" })).toBe(false)
      expect(ensureIsolatedMacOsKeychainSync(tmp, { platform: "win32" })).toBe(false)
      expect(ensureIsolatedMacOsKeychainSync(undefined, { platform: "darwin" })).toBe(false)
      expect(
        ensureIsolatedMacOsKeychainSync(NodePath.join(tmp, "does-not-exist"), {
          platform: "darwin",
        }),
      ).toBe(false)
      expect(ensureIsolatedMacOsKeychainSync(`${tmp}\nnewline`, { platform: "darwin" })).toBe(false)
      expect(ensureIsolatedMacOsKeychainSync(`${tmp}\rreturn`, { platform: "darwin" })).toBe(false)
      expect(ensureIsolatedMacOsKeychainSync(`${tmp}\0null`, { platform: "darwin" })).toBe(false)
      expect(ensureIsolatedMacOsKeychainSync("/", { platform: "darwin" })).toBe(false)
      expect(ensureIsolatedMacOsKeychainSync("/System", { platform: "darwin" })).toBe(false)
      expect(ensureIsolatedMacOsKeychainSync("/SYSTEM", { platform: "darwin" })).toBe(false)
      expect(ensureIsolatedMacOsKeychainSync("/Library", { platform: "darwin" })).toBe(false)
      expect(ensureIsolatedMacOsKeychainSync("/LIBRARY", { platform: "darwin" })).toBe(false)
      expect(ensureIsolatedMacOsKeychainSync("/Users", { platform: "darwin" })).toBe(false)
      expect(ensureIsolatedMacOsKeychainSync("/USERS", { platform: "darwin" })).toBe(false)
      expect(ensureIsolatedMacOsKeychainSync("/private", { platform: "darwin" })).toBe(false)
      expect(ensureIsolatedMacOsKeychainSync("/PRIVATE", { platform: "darwin" })).toBe(false)
      expect(ensureIsolatedMacOsKeychainSync(NodeOS.homedir(), { platform: "darwin" })).toBe(false)
      expect(ensureIsolatedMacOsKeychainSync(NodeOS.homedir().toUpperCase(), { platform: "darwin" })).toBe(false)
      expect(ensureIsolatedMacOsKeychainSync(NodeOS.userInfo().homedir, { platform: "darwin" })).toBe(false)
      expect(ensureIsolatedMacOsKeychainSync(NodeOS.userInfo().homedir.toUpperCase(), { platform: "darwin" })).toBe(
        false,
      )
      if (process.env.HOME) {
        expect(ensureIsolatedMacOsKeychainSync(process.env.HOME, { platform: "darwin" })).toBe(false)
        expect(ensureIsolatedMacOsKeychainSync(process.env.HOME.toUpperCase(), { platform: "darwin" })).toBe(false)
      }
      expect(NodeFS.existsSync(NodePath.join(tmp, "Library"))).toBe(false)
    } finally {
      NodeFS.rmSync(tmp, { recursive: true, force: true })
    }
  })

  darwinTest("rejects symlink target, unsafe symlink ancestor, and symlink traversal beneath synthetic HOME", () => {
    resetIsolatedMacOsKeychainCache()
    const tmp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "isolated-kc-sym-"))
    const outside = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "isolated-kc-outside-"))
    try {
      // Case 1: Target home itself is a symlink pointing to an existing directory.
      const homeSymlink = NodePath.join(tmp, "home-link")
      NodeFS.symlinkSync(outside, homeSymlink)
      expect(ensureIsolatedMacOsKeychainSync(homeSymlink, { platform: "darwin", createHomeDir: true })).toBe(false)
      expect(NodeFS.readdirSync(outside)).toEqual([])

      // Case 2: An ancestor symlink redirects into the real host home.
      const hostLink = NodePath.join(tmp, "host-link")
      NodeFS.symlinkSync(NodeOS.homedir(), hostLink)
      const nestedUnderHostLink = NodePath.join(hostLink, "ocgnull-should-never-create")
      expect(ensureIsolatedMacOsKeychainSync(nestedUnderHostLink, { platform: "darwin", createHomeDir: true })).toBe(
        false,
      )
      expect(NodeFS.existsSync(NodePath.join(NodeOS.homedir(), "ocgnull-should-never-create"))).toBe(false)

      // Case 3: Library/Preferences is a symlink pointing outside synthetic HOME.
      const tmp1 = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "isolated-kc-sym1-"))
      try {
        NodeFS.mkdirSync(NodePath.join(tmp1, "Library"), { recursive: true, mode: 0o700 })
        NodeFS.symlinkSync(outside, NodePath.join(tmp1, "Library", "Preferences"))
        expect(ensureIsolatedMacOsKeychainSync(tmp1, { platform: "darwin" })).toBe(false)
        expect(NodeFS.readdirSync(outside)).toEqual([])
      } finally {
        NodeFS.rmSync(tmp1, { recursive: true, force: true })
      }

      // Case 4: .keychain-pass is a symlink to an outside sentinel file.
      const tmp2 = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "isolated-kc-sym2-"))
      const sentinelFile = NodePath.join(outside, "sentinel.txt")
      NodeFS.writeFileSync(sentinelFile, "do-not-overwrite", "utf8")
      try {
        NodeFS.mkdirSync(NodePath.join(tmp2, "Library", "Keychains"), {
          recursive: true,
          mode: 0o700,
        })
        NodeFS.symlinkSync(sentinelFile, NodePath.join(tmp2, "Library", "Keychains", ".keychain-pass"))
        expect(ensureIsolatedMacOsKeychainSync(tmp2, { platform: "darwin" })).toBe(false)
        expect(NodeFS.readFileSync(sentinelFile, "utf8")).toBe("do-not-overwrite")
      } finally {
        NodeFS.rmSync(tmp2, { recursive: true, force: true })
      }
    } finally {
      NodeFS.rmSync(tmp, { recursive: true, force: true })
      NodeFS.rmSync(outside, { recursive: true, force: true })
    }
  })

  darwinTest(
    "provisions an isolated 0600 macOS keychain, supports Claude CLI security -i add/find/delete, preserves keychain on transient errors, survives lock+unlock and missing pass recovery, and never mutates host Keychain",
    () => {
      resetIsolatedMacOsKeychainCache()
      const hostDefaultBefore = NodeChildProcess.spawnSync("/usr/bin/security", ["default-keychain"], {
        encoding: "utf8",
      }).stdout
      const hostListBefore = NodeChildProcess.spawnSync("/usr/bin/security", ["list-keychains"], {
        encoding: "utf8",
      }).stdout

      const parent = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "isolated kc test-"))
      const tmp = NodePath.join(parent, "nested-home")
      try {
        expect(ensureIsolatedMacOsKeychainSync(tmp, { platform: "darwin", createHomeDir: true })).toBe(true)
        const canonicalHome = NodeFS.realpathSync(tmp)

        const paths = resolveIsolatedMacOsKeychainPaths(canonicalHome)
        expect(NodeFS.existsSync(paths.keychainPath)).toBe(true)
        expect(NodeFS.existsSync(paths.passFilePath)).toBe(true)
        expect(NodeFS.existsSync(paths.securityPlistPath)).toBe(true)
        expect(NodeFS.statSync(paths.keychainsDir).mode & 0o777).toBe(0o700)
        expect(NodeFS.statSync(paths.preferencesDir).mode & 0o777).toBe(0o700)
        expect(NodeFS.statSync(paths.keychainPath).mode & 0o777).toBe(0o600)
        expect(NodeFS.statSync(paths.passFilePath).mode & 0o777).toBe(0o600)
        expect(NodeFS.statSync(paths.securityPlistPath).mode & 0o777).toBe(0o600)

        const isolatedEnv = { PATH: "/usr/bin:/bin", HOME: canonicalHome, USER: "testuser" }
        const defaultKc = NodeChildProcess.spawnSync("/usr/bin/security", ["default-keychain"], {
          encoding: "utf8",
          env: isolatedEnv,
        })
        expect(defaultKc.status).toBe(0)
        expect(defaultKc.stdout).toContain(paths.keychainPath)

        const service = "Claude Code-credentials-01234567"
        const payload = JSON.stringify({ claudeAiOauth: { accessToken: "synthetic-token" } })
        const hex = Buffer.from(payload, "utf8").toString("hex")

        const addRes = NodeChildProcess.spawnSync("/usr/bin/security", ["-i"], {
          input: `add-generic-password -U -a "testuser" -s "${service}" -X "${hex}"\n`,
          encoding: "utf8",
          env: isolatedEnv,
        })
        expect(addRes.status).toBe(0)

        // Transient spawn error must NOT unlink or wipe the valid isolated keychain or its stored credential.
        const passBeforeTransient = NodeFS.readFileSync(paths.passFilePath, "utf8")
        const kcInodeBeforeTransient = NodeFS.statSync(paths.keychainPath).ino
        expect(
          ensureIsolatedMacOsKeychainSync(tmp, {
            platform: "darwin",
            forceUnlock: true,
            securityBinary: NodePath.join(parent, "nonexistent-security-bin"),
          }),
        ).toBe(false)
        expect(NodeFS.existsSync(paths.keychainPath)).toBe(true)
        expect(NodeFS.statSync(paths.keychainPath).ino).toBe(kcInodeBeforeTransient)
        expect(NodeFS.readFileSync(paths.passFilePath, "utf8")).toBe(passBeforeTransient)

        // Simulate reboot / logout by locking the keychain, then re-unlocking via helper.
        const lockRes = NodeChildProcess.spawnSync("/usr/bin/security", ["lock-keychain", paths.keychainPath], {
          encoding: "utf8",
          env: isolatedEnv,
        })
        expect(lockRes.status).toBe(0)

        expect(ensureIsolatedMacOsKeychainSync(tmp, { platform: "darwin", forceUnlock: true })).toBe(true)

        const findRes = NodeChildProcess.spawnSync(
          "/usr/bin/security",
          ["find-generic-password", "-a", "testuser", "-s", service, "-w"],
          { encoding: "utf8", env: isolatedEnv },
        )
        expect(findRes.status).toBe(0)
        expect(findRes.stdout.trim()).toBe(payload)

        // Deleting com.apple.security.plist must self-heal on next call.
        NodeFS.unlinkSync(paths.securityPlistPath)
        expect(ensureIsolatedMacOsKeychainSync(tmp, { platform: "darwin" })).toBe(true)
        expect(NodeFS.existsSync(paths.securityPlistPath)).toBe(true)

        const delRes = NodeChildProcess.spawnSync(
          "/usr/bin/security",
          ["delete-generic-password", "-a", "testuser", "-s", service],
          { encoding: "utf8", env: isolatedEnv },
        )
        expect(delRes.status).toBe(0)

        // Corrupting or deleting .keychain-pass while keychain exists must recover cleanly instead of deadlocking.
        NodeFS.unlinkSync(paths.passFilePath)
        invalidateIsolatedMacOsKeychainCache(tmp)
        expect(ensureIsolatedMacOsKeychainSync(tmp, { platform: "darwin", forceUnlock: true })).toBe(true)
        const addAfterRecover = NodeChildProcess.spawnSync("/usr/bin/security", ["-i"], {
          input: `add-generic-password -U -a "testuser" -s "${service}" -X "${hex}"\n`,
          encoding: "utf8",
          env: isolatedEnv,
        })
        expect(addAfterRecover.status).toBe(0)

        // Corrupting .keychain-pass contents also recovers cleanly.
        NodeFS.writeFileSync(paths.passFilePath, "not-valid-hex!\n", { mode: 0o600 })
        invalidateIsolatedMacOsKeychainCache(tmp)
        expect(ensureIsolatedMacOsKeychainSync(tmp, { platform: "darwin", forceUnlock: true })).toBe(true)

        // Verify the host user's default keychain and search list were never touched.
        const hostDefaultAfter = NodeChildProcess.spawnSync("/usr/bin/security", ["default-keychain"], {
          encoding: "utf8",
        }).stdout
        const hostListAfter = NodeChildProcess.spawnSync("/usr/bin/security", ["list-keychains"], {
          encoding: "utf8",
        }).stdout
        expect(hostDefaultAfter).toBe(hostDefaultBefore)
        expect(hostListAfter).toBe(hostListBefore)
      } finally {
        NodeFS.rmSync(parent, { recursive: true, force: true })
      }
    },
  )

  test.skipIf(process.platform !== "darwin")(
    "never wipes valid isolated keychain or passfile on transient non-zero unlock exit codes",
    () => {
      const parent = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "ocgnull-kc-transient-"))
      const tmp = NodePath.join(parent, "home")
      const stubPath = NodePath.join(parent, "security-transient-fail.sh")
      try {
        NodeFS.mkdirSync(tmp, { mode: 0o700 })
        expect(ensureIsolatedMacOsKeychainSync(tmp, { platform: "darwin" })).toBe(true)
        const paths = resolveIsolatedMacOsKeychainPaths(NodeFS.realpathSync(tmp))
        const passBefore = NodeFS.readFileSync(paths.passFilePath, "utf8")
        expect(NodeFS.existsSync(paths.keychainPath)).toBe(true)

        NodeFS.writeFileSync(
          stubPath,
          "#!/bin/sh\necho 'security: transient lock contention' >&2\nexit 1\n",
          { mode: 0o700 },
        )
        invalidateIsolatedMacOsKeychainCache(tmp)
        const ok = ensureIsolatedMacOsKeychainSync(tmp, {
          platform: "darwin",
          forceUnlock: true,
          securityBinary: stubPath,
        })
        expect(ok).toBe(false)
        expect(NodeFS.existsSync(paths.keychainPath)).toBe(true)
        expect(NodeFS.existsSync(paths.passFilePath)).toBe(true)
        expect(NodeFS.readFileSync(paths.passFilePath, "utf8")).toBe(passBefore)
      } finally {
        NodeFS.rmSync(parent, { recursive: true, force: true })
      }
    },
  )
})
