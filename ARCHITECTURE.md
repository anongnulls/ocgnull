# Architecture

The terminal UI, browser workspace, and macOS `.app` are all clients of the same local HTTP/WebSocket session API. The server owns project discovery, provider connections, tool execution, and SQLite session storage, so a running background service can outlive individual client windows.

## Entry points

| Command / Surface | Role | Source |
| --- | --- | --- |
| `ocgnull` | Fullscreen OpenTUI client; attaches to or starts the managed local service. | [packages/cli/src/commands/handlers/default.ts](packages/cli/src/commands/handlers/default.ts) |
| `ocgnull mini` | Compact inline terminal client (`--continue` or `--session <id>`). | [packages/tui/src/mini](packages/tui/src/mini) |
| `ocgnull run` | Single-turn CLI execution with tool support. | [packages/cli/src/commands/commands.ts](packages/cli/src/commands/commands.ts) |
| `ocgnull acp` | Agent Client Protocol endpoint for external editors. | [packages/cli/src/commands/handlers/acp.ts](packages/cli/src/commands/handlers/acp.ts) |
| `ocgnull serve` | Foreground HTTP/WebSocket server serving the API and embedded web UI. | [packages/server/src](packages/server/src), [packages/cli/src/services/web-ui.ts](packages/cli/src/services/web-ui.ts) |
| Browser UI | SolidJS workspace client and WebSocket PTY terminal. | [packages/app/src](packages/app/src), [packages/client/src/solid/pty.ts](packages/client/src/solid/pty.ts) |
| `ocgnull.app` (macOS) | Native Cocoa window hosting a loopback-restricted `WKWebView`. | [macos/main.m](macos/main.m) |

[server-connection.ts](packages/cli/src/services/server-connection.ts) supports three connection modes:

1. **Managed service (default):** Shares one loopback server across clients (`ocgnull service status` / `ocgnull service stop`).
2. **Standalone (`--standalone`):** Runs a private server scoped to a single CLI invocation while still reading the active profile.
3. **Explicit URL (`--server <url>`):** Connects to an existing server (for example over an `ssh -L` tunnel).

On macOS, `ocgnull.app` probes for an active local service first; if none is running, it spawns a child server on an ephemeral loopback port and waits on a readiness pipe. Closing the window hides it without killing the backend; quitting terminates only an app-owned child server.

## Request lifecycle

1. **Workspace & config:** The server resolves `OCGNULL_HOME`, workspace roots, and allowed configuration plugins ([discovery.ts](packages/core/src/config/discovery.ts), [packages/core/src/config/plugin](packages/core/src/config/plugin)).
2. **Provider & model resolution:** [Provider plugins](packages/core/src/plugin/provider) combine credentials with the bundled [model catalog snapshot](packages/core/src/models-dev/snapshot.txt).
3. **Model request:** [model-request.ts](packages/core/src/session/model-request.ts) and [protocol adapters](packages/ai/src/protocols) assemble and stream requests.
4. **Tools & MCP:** [packages/core/src/session](packages/core/src/session) mediates tool permissions and [MCP clients](packages/core/src/mcp).
5. **Persistence:** Session transcripts and state are stored in SQLite under [packages/core/src/database](packages/core/src/database).

Shared types live in [packages/schema](packages/schema) and [packages/protocol](packages/protocol); web components live in [packages/ui](packages/ui), [packages/session-ui](packages/session-ui), and [packages/gui-plugins](packages/gui-plugins). Terminal and web themes resolve independently, so appearance changes should be verified in both surfaces.

## Profile and network boundaries

[global-roots.ts](packages/util/src/global-roots.ts) places configuration, data, cache, state, and temporary files inside `~/.ocgnull` (overridden via `OCGNULL_HOME` before startup; inspect with `ocgnull debug paths`).

Runtime outbound checks live in [egress-firewall.ts](packages/util/src/security/egress-firewall.ts), outbound header filtering in [app-node-platform.ts](packages/util/src/effect/app-node-platform.ts), and server CORS/CSP enforcement in [cors.ts](packages/server/src/cors.ts). These checks apply to instrumented runtime transports and do not sandbox arbitrary subprocesses.

## Build pipeline

`just build` runs [packages/cli/script/build.ts](packages/cli/script/build.ts). [app-assets.ts](packages/cli/script/app-assets.ts) builds `packages/app/dist`, strips source maps, compresses the static bundle, and embeds it into the compiled executable at `packages/cli/dist/cli-<os>-<arch>/bin/ocgnull`. On macOS, [scripts/build-macos-app.mjs](scripts/build-macos-app.mjs) compiles `macos/main.m`, bundles the CLI helper and icon assets into `packages/cli/dist/ocgnull.app`, signs it, and runs its native self-test.
