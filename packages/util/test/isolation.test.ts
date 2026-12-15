import { describe, expect, test } from "bun:test"
import os from "node:os"
import path from "node:path"
import {
  buildBareIsolatedEnv,
  resolveProviderPathsFromBase,
  resolvePtySocketDir,
  stripAmbientSecretsFromEnv,
} from "../src/isolation.js"

describe("isolation helpers", () => {
  test("buildBareIsolatedEnv falls back to os.userInfo().username on macOS when USER is stripped", () => {
    const paths = resolveProviderPathsFromBase(path.join(os.tmpdir(), "ocgnull-iso-test"), "claude")
    const env = buildBareIsolatedEnv({
      paths,
      source: { PATH: "/usr/bin:/bin" },
      platform: "darwin",
      preserveMacosUser: true,
      ensureDirs: false,
    })
    expect(env.USER).toBe(os.userInfo().username)
    expect(env.LOGNAME).toBe(os.userInfo().username)
    expect(env.HOME).toBe(paths.home)
  })

  test("resolvePtySocketDir prefers OCGNULL_PTY_SOCKET_DIR over OPENCODE_PTY_SOCKET_DIR", () => {
    const dir = resolvePtySocketDir({
      runDir: "/tmp/ocgnull-run",
      platform: "darwin",
      env: {
        OCGNULL_PTY_SOCKET_DIR: "/tmp/custom-ocgnull-pty",
        OPENCODE_PTY_SOCKET_DIR: "/tmp/legacy-opencode-pty",
      },
    })
    expect(dir).toBe("/tmp/custom-ocgnull-pty")
  })

  test("stripAmbientSecretsFromEnv strips ambient provider keys and server passwords by default while keeping HOME/PATH", () => {
    const cleaned = stripAmbientSecretsFromEnv({
      HOME: "/tmp/real-home",
      PATH: "/usr/bin:/bin",
      OPENAI_API_KEY: "sk-secret",
      ANTHROPIC_API_KEY: "sk-ant-secret",
      COHERE_API_KEY: "co-secret",
      HF_TOKEN: "hf_secret",
      AWS_SECRET_ACCESS_KEY: "aws-secret",
      OCGNULL_SERVER_PASSWORD: "boot-password",
      OPENCODE_PASSWORD: "legacy-password",
      CUSTOM_API_KEY: "custom-secret",
      MY_APP_FLAG: "keep-me",
    })
    expect(cleaned.HOME).toBe("/tmp/real-home")
    expect(cleaned.PATH).toBe("/usr/bin:/bin")
    expect(cleaned.MY_APP_FLAG).toBe("keep-me")
    expect(cleaned.OPENAI_API_KEY).toBeUndefined()
    expect(cleaned.ANTHROPIC_API_KEY).toBeUndefined()
    expect(cleaned.COHERE_API_KEY).toBeUndefined()
    expect(cleaned.HF_TOKEN).toBeUndefined()
    expect(cleaned.AWS_SECRET_ACCESS_KEY).toBeUndefined()
    expect(cleaned.OCGNULL_SERVER_PASSWORD).toBeUndefined()
    expect(cleaned.OPENCODE_PASSWORD).toBeUndefined()
    expect(cleaned.CUSTOM_API_KEY).toBeUndefined()

    const optIn = stripAmbientSecretsFromEnv(
      {
        HOME: "/tmp/real-home",
        OPENAI_API_KEY: "sk-secret",
        OCGNULL_SERVER_PASSWORD: "boot-password",
        OCGNULL_ALLOW_AMBIENT_AUTH: "1",
      },
    )
    expect(optIn.OPENAI_API_KEY).toBe("sk-secret")
    expect(optIn.OCGNULL_SERVER_PASSWORD).toBeUndefined()
  })
})
