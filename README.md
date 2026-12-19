# ocgnull

> **Independent Fork:** `ocgnull` is an independent, community-maintained MIT fork of [anomalyco/opencode](https://github.com/anomalyco/opencode). It is **not** affiliated with, endorsed by, or sponsored by Anomaly Innovations, Inc. or any third-party AI provider.
>
> **100% Source-Only — Zero Prebuilt Binaries · No Official npm, PyPI, crates.io, or Homebrew Packages:** The sole canonical source repository is `https://github.com/tenignull/ocgnull`. Treat any prebuilt executable, installer, Homebrew tap/cask, or registry package bearing this name as unofficial and untrusted.

A local-first coding agent with terminal and browser interfaces. A single compiled executable bundles the CLI, OpenTUI terminal client, HTTP/WebSocket server, and web UI; on macOS, `just build` also compiles a native Cocoa/WKWebView `.app` wrapper.

## Verify source & build locally

Verify signed commits and annotated tags in a Git clone using `git verify-commit` / `git verify-tag` against the official SSH signing key fingerprint `SHA256:yJPC2aYXhYq53vJzoT/TAvcXEIQxAEfV1hEb5jPm0Fs` (do **not** rely on GitHub `/archive/*.tar.gz` tarballs, which are unsigned and non-deterministic).

Before building, [verify the baseline tag and current commit](SECURITY.md#verify-a-fresh-clone).

Requires a local macOS or Linux build toolchain:

- Git, Bash, `just` 1.59.0, Bun 1.4.5, Node.js 22.24.0 or a patched 24.x/26.x release, Python 3, and ripgrep (`rg`).
- macOS 14+ with Xcode Command Line Tools and `sandbox-exec`.
- On Linux: GCC, `iproute2`, `util-linux`, `strace`, `unzip` (Debian/Ubuntu), and user/network namespace support for `just test-egress`.

```sh
git clone https://github.com/tenignull/ocgnull.git
cd ocgnull
just install
just build
just check
target="$(node -p 'process.platform + "-" + process.arch')"
export PATH="$PWD/packages/cli/dist/cli-$target/bin:$PATH"
ocgnull --version
if [ "$(uname -s)" = Darwin ]; then open packages/cli/dist/ocgnull.app; fi
```

`just install` installs locked dependencies (`--ignore-scripts`) and compiles the workspace. Use `just build` for incremental rebuilds and `just check` to run the build, static audit, and sandboxed runtime checks together.

Outputs:
- Standalone CLI/server/TUI: `packages/cli/dist/cli-<os>-<arch>/bin/ocgnull`
- macOS app bundle: `packages/cli/dist/ocgnull.app`

Set `OCGNULL_BIN_DIR` before `just install` to symlink `ocgnull` onto your `PATH`, or `OCGNULL_APP_INSTALL_DIR` on macOS to copy `ocgnull.app` into an applications directory (both refuse to overwrite existing destinations; keep the checkout in place when using a CLI symlink).

See [docs/INSTALL.md](docs/INSTALL.md) for detailed build and uninstall steps, and [docs/SSH.md](docs/SSH.md) for running `ocgnull` on remote machines over SSH.

## Non-Redistributable Local Build Notice

`ocgnull` is distributed strictly as source code. Local builds produced by `just install` / `just build` are for personal use only and **must not be redistributed**:

- **`@anthropic-ai/claude-agent-sdk`:** Local builds install the unmodified official `@anthropic-ai/claude-agent-sdk` package into local `node_modules` under Anthropic's Commercial Terms of Service (externalized from compiled JS/Bun bundles in `packages/cli/script/build.ts`, with bundled platform binary optional dependencies stripped via `vendor/external-client`).
- **`@opentui/core-*` / Embedded Decode-Only FFmpeg 9.0.2 (`LGPL-2.1-or-later`):** Local builds link `@opentui/core-*` containing decode-only FFmpeg 9.0.2 (H.264/AAC; GPL/nonfree disabled). H.264/AVC and AAC decoding may be subject to third-party patents in certain jurisdictions. Complete `LGPL-2.1-or-later` notices and relinking instructions (`LICENSE-FFMPEG`, `FFMPEG-SOURCE.md`) are copied into `packages/cli/dist/cli-<target>/licenses/` and `packages/cli/dist/ocgnull.app/Contents/Resources/licenses/`.

See [NOTICE](NOTICE) and [THIRD_PARTY_LICENSES.txt](THIRD_PARTY_LICENSES.txt) for complete legal notices.

## Usage notes

- Run `ocgnull --standalone` for a self-contained terminal session, or `ocgnull --standalone models` to inspect configured models. The list remains empty until a provider is configured.
- Run `ocgnull serve` in a trusted workspace to start the browser UI, then run the printed pairing command from a second shell to obtain a single-use local link.
- Running `ocgnull` without `--standalone` starts or attaches to the managed background service (`ocgnull service status` / `ocgnull service stop`).
- On macOS, a lightweight Cocoa/WKWebView shell replaces Electron. Electron-only features (embedded browser pane, browser profile import) are not included.
- Hosted remote tunnels and built-in auto-updaters are removed; use `ssh -L` for remote access and rebuild from source for updates.
- Configured MCP servers remain disconnected at startup unless connected manually or listed in `OCGNULL_START_MCP` (comma-separated) on the server environment, and disconnect once active tasks complete.

### Provider accounts

Provider credentials stored inside `OCGNULL_HOME` are used by default; ambient host API-key environment variables and host cloud SDK credential files (`~/.aws`, `~/.config/gcloud`, `~/.azure`) are ignored unless `OCGNULL_ALLOW_AMBIENT_AUTH=1` is explicitly set. Leave `OCGNULL_ALLOW_BACKGROUND_PROVIDER_REFRESH` unset to disable [periodic background model discovery](PRIVACY_AUDIT.md#outbound-network-activity).

- **Claude Code:** Requires a local `claude` binary ([minimum version 2.1.248](packages/core/src/plugin/provider/claude-agent/claude/probe.ts)). Uses an isolated profile under `<OCGNULL_HOME>/providers/claude` (legacy `<OCGNULL_HOME>/claude` is migrated automatically) with a bare synthetic `HOME` and `XDG_*`. On macOS, `ocgnull` automatically provisions and unlocks a dedicated `0600` isolated file keychain (`<OCGNULL_HOME>/providers/claude/home/Library/Keychains/isolated.keychain-db`, companion `0600` `.keychain-pass`, and `Library/Preferences/com.apple.security.plist`) so `claude` never touches the host Login Keychain. Sign in with `ocgnull auth login claude-agent`.
- **OpenCode Account / Go / Zen:** Sign in with `ocgnull auth login opencode` (unified device OAuth via `OCGNULL_OPENCODE_OAUTH_CLIENT_ID`, default `opencode-cli`, or a Console API key — covers both OpenCode Go and Zen; legacy direct Go API keys can also be saved via `ocgnull auth login opencode-go`). Authenticated sessions refresh workspace models from `https://opencode.ai/inference/{go/,}openai/v1/models` (`ocgnull reload` marks cached config/models stale and rebuilds the Location so the next read re-fetches them; failed fetches may retain last-known-good fallback values, so it is a refresh attempt rather than a policy-verification step) and automatically send only the required `x-opencode-org-id` and opaque per-session `x-opencode-session` headers for routing and prompt caching whenever a request targets OpenCode hosted inference (by provider or effective model URL), confined to `opencode.ai`. Unauthenticated free-tier access, background watches, cloud artifact uploads, and idle polling remain disabled by default; OpenCode's own endpoints are restricted to `https://opencode.ai/{console,inference,zen}` and `wss://opencode.ai/{inference,zen}` (workspace configs may additionally declare org-managed third-party providers or remote MCP servers).
- **Google AI Ultra:** Requires your own approved Gemini Desktop OAuth client (`OCGNULL_GOOGLE_CLIENT_ID` and `OCGNULL_GOOGLE_CLIENT_SECRET`); no OAuth credentials ship with the repository.
- Additional [provider plugins](packages/core/src/plugin/provider/) include Codex, ChatGPT, GitHub Copilot, and xAI.

## Profiles, network scope and security

State defaults to `~/.ocgnull` and can be redirected with `OCGNULL_HOME` before process launch. External harnesses (`<OCGNULL_HOME>/providers/<driver>/{home,xdg}`) and local stdio MCP servers (`<OCGNULL_HOME>/mcp/<server>/{home,xdg}`) run with a bare synthetic `HOME` and `XDG_*` allowlist, and PTY daemon sockets default to `<OCGNULL_HOME>/run/pty` (falling back to `/tmp` only when Unix `sun_path` limits are exceeded). Sending prompts, enabling tools or MCP servers, or invoking external CLI providers will transmit relevant context to those destinations. Review [PRIVACY_AUDIT.md](PRIVACY_AUDIT.md) for the exact scope of built-in egress filters, header stripping, and automated test coverage.

Report suspected security or privacy issues through the private process in [SECURITY.md](SECURITY.md).

## Provenance and license

`ocgnull` is an independent [MIT-licensed](LICENSE) fork of [anomalyco/opencode](https://github.com/anomalyco/opencode), rooted at scrubbed baseline `ocgnull-baseline` (upstream commit `96dd994c395f0114bf8bc1509f845e81d6ccb494`).

[Quick reference](AGENTS.md) · [Architecture](ARCHITECTURE.md) · [Contributing](CONTRIBUTING.md) · [Notice](NOTICE) · [Third-party notices](THIRD_PARTY_LICENSES.txt)
