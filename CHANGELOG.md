# Changelog

## Unreleased

### Added & Changed
- **Single standalone executable:** Bundles the CLI, OpenTUI client, ACP handler, HTTP/WebSocket server, and embedded SolidJS web UI.
- **Isolated default profile:** Stores configuration, session databases, and state under `~/.ocgnull` (configurable via `OCGNULL_HOME`).
- **Bundled model metadata:** Ships an offline catalog snapshot; models become available once a provider is configured.
- **Native macOS shell:** Replaces the Electron desktop package with a Cocoa/WKWebView `.app` (`packages/cli/dist/ocgnull.app`) that attaches to a local service or manages its own child server.
- **Default monochrome theme:** Provides pure black/white light and dark defaults while keeping alternate themes switchable.

### Removed / Disabled
- Removed the built-in auto-updater, hosted remote tunnel relay, crash reporters, and analytics packages; update by pulling source and rebuilding.
- Removed automatic binary downloads during build; install ripgrep (`rg`) locally. Project plugins and remote instruction URLs require explicit opt-in.

### Upstream history
Upstream release notes prior to the scrubbed baseline (`96dd994c395f0114bf8bc1509f845e81d6ccb494`) are available in the upstream `anomalyco/opencode` repository.
