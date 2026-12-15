# ocgnull

## Build and verify

Prerequisites: Git, Bash, `just` 1.59.0, Bun 1.4.5, Node.js 22.24.0 or a patched 24.x/26.x release, Python 3, ripgrep (`rg`).
macOS 14+ requires Xcode Command Line Tools and `sandbox-exec`.
Linux verification requires GCC, `iproute2`, `util-linux`, `strace`, `unzip` (Debian/Ubuntu), and user/network namespaces.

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

- CLI binary: `packages/cli/dist/cli-<os>-<arch>/bin/ocgnull`
- macOS app: `packages/cli/dist/ocgnull.app`
- Launch: `ocgnull --standalone` (TUI) or `ocgnull serve` + printed pairing command (browser).
- Optional install destinations: `OCGNULL_BIN_DIR` (CLI symlink) and `OCGNULL_APP_INSTALL_DIR` (macOS `.app` copy); both fail closed if targets already exist.
- Full guides: [docs/INSTALL.md](docs/INSTALL.md) and [docs/SSH.md](docs/SSH.md).

## Runtime environment

- `OCGNULL_HOME` — isolated profile directory (default `~/.ocgnull`); always use a temporary directory for tests.
- `OCGNULL_ALLOW_AMBIENT_AUTH=1` — opt in to ambient host provider env vars and cloud SDK default credential chains (disabled by default).
- `OCGNULL_STRICT_EGRESS=1` — restricts covered transports to loopback and `OCGNULL_ALLOWED_EGRESS_HOSTS` (comma-separated); denials raise `ERR_OCGNULL_EGRESS_BLOCKED`.
- `just check` runs `build`, `audit-privacy`, and `test-egress` (`OCGNULL_REQUIRE_OS_SANDBOX=1`).

## Repository invariants

- Keep all runtime state under `OCGNULL_HOME` (`providers/`, `mcp/`, `run/`, `data/`, `config/`, `state/`, `cache/`, `tmp/`) and never read or modify external tool profiles or ambient host credentials unless explicitly opted in.
- Preserve both the default monochrome palette and switchable alternate themes across GUI and TUI surfaces.
- Keep secrets, real session logs, and private paths out of commits and public reports; see [PRIVACY_AUDIT.md](PRIVACY_AUDIT.md) and [SECURITY.md](SECURITY.md).
