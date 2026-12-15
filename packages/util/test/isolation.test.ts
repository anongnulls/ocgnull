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

  test("shell environments exclude VCS, package registry and cloud credentials by default", () => {
    const variables = [
      "GITHUB_TOKEN", "GH_TOKEN", "GITLAB_TOKEN", "NPM_TOKEN", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN",
      "AWS_SHARED_CREDENTIALS_FILE", "AWS_CONFIG_FILE", "AWS_WEB_IDENTITY_TOKEN_FILE", "AZURE_CONFIG_DIR",
      "GOOGLE_APPLICATION_CREDENTIALS", "HF_TOKEN_PATH", "custom_api_key", "SERVICE_PRIVATE_KEY", "CI_PASSWORD",
    ]
    const secrets = Object.fromEntries(variables.map((key) => [key, "fixture"]))
    const base = { HOME: "/home/test", PATH: "/bin", CARGO_HOME: "/home/test/.cargo" }
    expect(stripAmbientSecretsFromEnv({ ...base, ...secrets })).toEqual(base)
    expect(stripAmbientSecretsFromEnv(secrets, { allowAmbientAuth: true })).toEqual(secrets)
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
