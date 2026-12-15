# Application reference

This offline reference covers application features and configuration. Use the local repository, config files, and `/openapi.json` endpoint for details.

## CLI

Terminal and TUI preferences (`run`, `mini`, themes, input, sessions, tabs,
diffs, alerts, keybindings, terminal plugins, debugging) live in global
`~/.ocgnull/config/cli.json` (or `$OCGNULL_HOME/config/cli.json`).
There is no project-local CLI config. `OCGNULL_CLI_CONFIG_CONTENT` merges
inline JSON over it. Most settings are also under `Ctrl+P` → **Open settings**.

## Configuration

Global settings live in `ocgnull.json` or `ocgnull.jsonc` under
`~/.ocgnull/config` or `$OCGNULL_HOME/config`. Project settings use the
same filenames in the working directory or its `.ocgnull/` folder.
Discovery reads global config and the active working directory (`cwd`) without
walking ancestor directories. Settings in `.ocgnull/` override direct project
settings, and both override global settings.

Common fields: `model`, `default_agent`, `permissions`, `agents`,
`commands`, `plugins`, `providers`, `mcp`, `skills`, `instructions`,
`references`, `formatter`, `lsp`.

Config changes apply live. The server watches config files and
reloads agents, commands, skills, MCP servers, and plugins on save (and the TUI
watches `cli.json`). Use `/reload` to force a full reload.

## MCP servers

Configured under `mcp.servers`. Prefer the CLI so unrelated config is
preserved; pass `--global` unless the user wants project-local config:

```sh
ocgnull mcp add <name> --global --url <remote-url>
ocgnull mcp list
```

For header-based auth, use `{env:MCP_API_KEY}` instead of inline secrets.

## Service

Clients such as the TUI and native desktop app connect to a shared local
loopback background service that owns sessions, config, plugins, permissions,
and tool execution. It starts automatically; only restart it if stuck or
unhealthy, not for config changes:

```sh
ocgnull service restart
ocgnull service status
```

## API

The server exposes a local HTTP API described at `/openapi.json`.

Use your built-in tools first (including `tools.local.*` and other Code Mode
namespaces in `search(...)`). Only fall back to `ocgnull api` for things they
do not cover; it handles service discovery and auth and accepts either
`<method> <path>` or an OpenAPI operation ID:

```sh
ocgnull api get /api/info
ocgnull api post /api/example --data '{"key":"value"}'
ocgnull api get /api/example --header 'X-Example:value'
```

Request bodies default to `Content-Type: application/json`. When connected to
an explicit server, reuse its configured server and auth context.

## Client

The generated TypeScript HTTP client exposes Promise-based resource clients
and async iterables for streams. Its `/effect` entrypoint exposes typed Effects,
Streams, decoded
schemas, and a `Service` API for managing the local background service.

## Troubleshooting

First determine whether the problem is in the client, shared server, or one
project:

- Check `ocgnull service status` and `ocgnull api get /api/info`.
- Run `ocgnull --standalone` (private server) to isolate shared-service issues.
- Inspect the log directory (`role=cli` for client startup, `role=server` for
  sessions, providers, plugins, permissions, tools).
- Reproduce once with `OCGNULL_LOG_LEVEL=DEBUG` when normal logs aren't enough.
- Do not delete or edit the database, service registration, or service config
  while diagnosing; back up persistent data before inspecting externally.
- Redact API keys, auth headers, prompts, file contents, and other sensitive
  data before sharing diagnostics.
