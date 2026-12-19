# Privacy and network scope in `ocgnull`

This document describes what network activity `ocgnull` can initiate, what controls are implemented in source, and what the automated checks verify. Build-time dependency downloads are separate from runtime operation, and automated tests cover specific local scenarios rather than live third-party provider accounts.

## Outbound network activity

During installation (`just install`), `bun install --frozen-lockfile --ignore-scripts` downloads locked packages from the configured registry. Once built, runtime network activity depends on what you enable:

| Action | Component and destination | Data involved and notes |
| --- | --- | --- |
| Open a workspace, resume a session, or use the browser terminal | CLI, web client, or macOS app connects to the configured session server (loopback by default, or the `--server` host). | Workspace paths, terminal I/O, session messages, and pairing tokens. Background services continue running until stopped. |
| Sign in to a model provider | [Provider plugins](packages/core/src/plugin/provider/) or external CLIs contact the chosen provider's authentication and API endpoints. | OAuth/account tokens, plan metadata, and any client identifiers required by that provider route. When an OpenCode account or direct Go key is connected, startup performs cached authenticated fetches to `https://opencode.ai/console/api/v2/config` and `https://opencode.ai/inference/{go/,}openai/v1/models` to load entitled workspace providers and newly released models (`ocgnull reload` marks this cache stale so the next read re-fetches; failed fetches may retain last-known-good fallback values); no requests are sent when signed out. |
| View usage limits (when signed in to OpenCode) | [Usage limits](packages/core/src/usage-limits.ts) queries `https://opencode.ai/console/api/policies/current-budgets` and `https://opencode.ai/zen/go/v1/usage`. | Authorization token and workspace org ID (`x-org-id` / `x-opencode-org-id`). No requests are sent unless an OpenCode account is connected. |
| Enable `OCGNULL_ALLOW_BACKGROUND_PROVIDER_REFRESH=1` | [Background refresh](packages/core/src/plugin/provider/refresh.ts), [OpenCode provider](packages/core/src/plugin/provider/opencode.ts), and [local servers](packages/core/src/plugin/provider/local.ts) periodically poll connected providers (e.g., OpenAI, OpenCode, GitHub Copilot) for model/workspace updates. | Authorization headers and model/config requests. Periodic background polling is disabled by default; unset the variable and restart the server to turn it off. |
| Send a prompt or run a turn | [Request builder](packages/core/src/session/model-request.ts) and [protocol adapters](packages/ai/src/protocols/) call the selected model endpoint. | Conversation messages, system instructions, referenced files, and tool schemas/results. |
| Enable tools, local plugins, or [MCP servers](packages/core/src/mcp/) | Local commands execute locally; remote MCP servers and network-capable tools contact their configured destinations. | Tool arguments, workspace contents, and any credentials configured for that server. |
| Enable remote instructions or skills | [Config loader](packages/core/src/config/plugin/) and [OpenCode provider](packages/core/src/plugin/provider/opencode.ts) fetch remote URLs or workspace instructions/skills only when `OCGNULL_ALLOW_REMOTE_CONFIG_URLS=1`. | Request URL and standard HTTP metadata; fetched content enters prompt context. |

Third-party providers and external CLI tools (such as `claude`) have their own authentication, metering, and telemetry policies that `ocgnull` cannot override. Review your provider's terms before using sensitive data.

## Checking the current server and tool activity

In **Settings → Server → Privacy & Security**, the web app shows the selected server’s strict network policy, count of distinct allowlist rules and host credential setting. These are read-only values from the authenticated server. Change the environment on that server and restart it to apply changes. Older servers may omit these values.

Both web timelines show per-tool observations at the end of a turn, including when tools are collapsed. Terminal views and ACP also report available observations. **Attempted** means the instrumented client started a request. **Response from** means it received an HTTP response, including an error status. [Summaries](packages/util/src/tool-network.ts) show only origins. Paths, parameters and credentials are omitted from these summaries. Tool inputs or output can still contain private data.

**Network destinations unknown** flags tools that can make independent connections, including shell commands and extensions. Missing observations do not prove that no connections occurred. Only [instrumented tool requests](packages/util/src/effect/tool-network.ts) are observed. This is not a trace of model traffic, every redirect, native code, or child processes.

The macOS window requests confirmation before opening an external HTTP or HTTPS link in the system browser. The confirmation shows the destination without URL credentials or query parameters. External browsers and separately invoked provider CLIs follow their own network policies.

## Built-in controls

- **Egress filter and header scrubbing:** [egress-firewall.ts](packages/util/src/security/egress-firewall.ts) blocks known telemetry, updater, catalog, relay, and cloud-metadata destinations across patched JS/Bun transports (allowing `opencode.ai` strictly over HTTPS on `/console`, `/inference`, and `/zen`, and WSS strictly on `/inference` and `/zen`, for authenticated OpenCode subscriptions while unconditionally blocking all `*.opencode.ai` subdomains and all other `opencode.ai` paths), while [outbound-headers.ts](packages/util/src/effect/outbound-headers.ts) strips optional SDK fingerprinting headers (preserving only `x-opencode-org-id` and opaque per-session `x-opencode-session` on `https://opencode.ai/{console,inference,zen}` and `wss://opencode.ai/{inference,zen}` where required for workspace routing, OpenCode Go request routing, prompt caching, and Go usage). Setting `OCGNULL_STRICT_EGRESS=1` on the server restricts covered transports to loopback and hosts listed in `OCGNULL_ALLOWED_EGRESS_HOSTS` (or legacy `OCGNULL_ALLOWED_HOSTS`; each entry matches subdomains, while built-in exclusions remain blocked). Policy denials raise `ERR_OCGNULL_EGRESS_BLOCKED`. The fetch wrapper removes custom headers on automatic cross-origin redirects and refuses to replay requests with methods other than GET or HEAD to a new origin.
- **Untrusted workspace protection:** Project-local plugins (`OCGNULL_ALLOW_PROJECT_PLUGINS`) and remote configuration URLs (`OCGNULL_ALLOW_REMOTE_CONFIG_URLS`) are disabled by default.
- **Provider account separation and ambient-auth gate:** Ambient host provider API-key/OAuth environment variables and cloud SDK credential chains (`~/.aws`, `~/.config/gcloud`, `~/.azure`, `fromNodeProviderChain`, `GoogleAuth` ADC, `az account get-access-token`) are ignored by default unless `OCGNULL_ALLOW_AMBIENT_AUTH=1` is set. Google plan sign-in requires your own Desktop OAuth client credentials (`OCGNULL_GOOGLE_CLIENT_ID` / `OCGNULL_GOOGLE_CLIENT_SECRET`). Claude Code runs in an isolated `<OCGNULL_HOME>/providers/claude` profile (auto-migrating legacy `<OCGNULL_HOME>/claude`) with a bare synthetic `HOME` and `XDG_*`; on macOS, [isolated-macos-keychain.ts](packages/util/src/isolated-macos-keychain.ts) provisions and unlocks a per-profile `0600` file keychain (`<synthetic HOME>/Library/Keychains/isolated.keychain-db`, companion `0600` `.keychain-pass`, and `Library/Preferences/com.apple.security.plist`) with strict symlink-traversal guards so the host Login Keychain is never touched, and `ocgnull auth login claude-agent` manages isolated sign-in (failing closed with `ERR_OCGNULL_EGRESS_BLOCKED` under `OCGNULL_STRICT_EGRESS=1`). Local stdio MCP servers spawn with `extendEnv: false` under `<OCGNULL_HOME>/mcp/<server>/{home,xdg}`, and PTY daemon sockets default to `<OCGNULL_HOME>/run/pty` (falling back to `/tmp` only when Unix `sun_path` limits are exceeded). See [README.md](README.md#provider-accounts).
- **Boundaries:** JavaScript-level egress checks cannot confine arbitrary native binaries or child processes spawned by tools. Use OS-level sandboxing, a separate user account, or a VM when working with untrusted code.

On macOS, sign-in, sign-out, status checks and model requests pass the same physical configuration path to Claude Code. This keeps system aliases such as `/tmp` and `/private/tmp` in one credential scope. An existing sign-in created under an alias may need to be repeated with `ocgnull auth login claude-agent`. The client does not copy credentials between scopes. Use real directories for the storage root and isolated profile. Linked profile directories are rejected before provisioning.

## Removed upstream surfaces and manifests

`ocgnull` removes the upstream Electron desktop package, hosted tunnel relays, crash reporting (`@sentry/*`), analytics, and automatic updaters, replacing the desktop wrapper with a native [macOS Cocoa/WKWebView shell](macos/main.m) and [embedded web assets](packages/cli/script/app-assets.ts). Model metadata is served from a bundled [local snapshot](packages/core/src/models-dev/snapshot.txt).

- [strip-manifest.json](strip-manifest.json) lists deleted upstream paths, banned dependencies, and blocked domains.
- [fork-stubs-manifest.json](fork-stubs-manifest.json) tracks fork-maintained modules and theme overrides.
- [gnull-contract.json](gnull-contract.json) records the upstream baseline commit (`96dd994c395f0114bf8bc1509f845e81d6ccb494`) under scrubbed-baseline history mode. Inspect fork commits with `git log --stat`.

## Automated verification

Build from source first, then run the static and runtime verification stages in a clean environment:

```sh
just audit-privacy
just test-egress
```

- `just audit-privacy` validates repository manifests, lockfiles, banned domains across source and compiled bundles, monochrome CSS rules, locale integrity, and user-facing strings.
- `just test-egress` runs with `OCGNULL_REQUIRE_OS_SANDBOX=1` using network and mount namespaces on Linux (`unshare -Urmn` with common resolver sockets masked). Each traced Linux fixture checks its `strace` socket records and `LD_PRELOAD` DNS records against loopback controls. The macOS `sandbox-exec` test checks IP and DNS containment but cannot count blocked attempts. On Linux runners where unprivileged user namespaces are disabled, `OCGNULL_ALLOW_SUDO_NETNS=1` enables a non-interactive `sudo` namespace fallback for the test harness only.
- [scripts/test-egress.mjs](scripts/test-egress.mjs) exercises cold CLI inspection, an interactive PTY session, a loopback model turn with header inspection, untrusted repository isolation, local web server CORS/CSP policy, silence under ambient provider/OTLP environment variables, and sentinel-leak regression checks covering harness/MCP synthetic homes, ambient-auth opt-in (`OCGNULL_ALLOW_AMBIENT_AUTH=1`), and PTY socket relocation.

The runtime suite also invokes the compiled executable and, on macOS, the app’s bundled helper from disposable directories. It verifies that the staged Claude Agent SDK initializes a local test CLI under the isolated profile and reports the signed-out state. No live subscription is used.

## Evaluating live workflows

Because mock loopback tests cannot capture real provider auth flows, long idle periods, or external CLI behavior, validate live setups in a disposable profile (`OCGNULL_HOME=$(mktemp -d)`) and synthetic workspace using an external network monitor. Test the CLI, TUI, local server, browser, and macOS app separately, and compare external clients directly under identical settings when attributing unexpected connections.

Report unexpected network behavior privately following [SECURITY.md](SECURITY.md).
