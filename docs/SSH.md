# Using `ocgnull` over SSH

`ocgnull` compiles into a single self-contained binary containing the CLI, OpenTUI terminal client, local HTTP/WebSocket server, and embedded web UI. When working on a remote Linux or macOS machine, you can run the TUI directly inside an SSH session or forward the remote server's loopback port with `ssh -L` to access the browser interface or attach a local `ocgnull --server` client.

## Remote access model

Hosted relay tunnels and automatic binary downloads are disabled in `ocgnull`:

- Hosted tunnel commands (`ocgnull pair --remote`, `ocgnull service set remote true`) are disabled in `packages/cli/src/services/remote-tunnel.ts`.
- Built-in binary updaters (`ocgnull upgrade`) are disabled; update by pulling source and rebuilding on each host.

Standard OpenSSH loopback forwarding (`ssh -L`) handles remote browser and CLI connections without introducing any third-party relay.

## Binary location and `$PATH`

There is no automatic remote bootstrapper; install or invoke `ocgnull` directly on the remote host:

- Compiled binary inside the checkout:
  `<checkout>/packages/cli/dist/cli-<os>-<arch>/bin/ocgnull` (for example `cli-linux-x64/bin/ocgnull` or `cli-darwin-arm64/bin/ocgnull`).
- Optional symlink created by `just install`:
  `~/.local/bin/ocgnull` (when `OCGNULL_BIN_DIR="$HOME/.local/bin"` is set).

Because the compiled executable is self-contained, neither `bun` nor `node` needs to be on the remote runtime `$PATH`. Add `~/.local/bin` to your remote shell `$PATH` or call the full binary path.

## Remote build prerequisites

- **Linux and macOS:** Git, Bash, `just` 1.59.0, Bun 1.4.5, Node.js 22.24.0 or a patched 24.x/26.x release, Python 3, and ripgrep (`rg`).
- **Linux:** Install `unzip` on Debian or Ubuntu. Running `just check` also requires GCC, `iproute2`, `util-linux`, `strace`, and unprivileged user/network namespaces.
- **macOS:** macOS 14+, Xcode Command Line Tools, and `sandbox-exec`.

## Building on a remote machine

Run these steps on the remote host. Keep the cloned directory in place while the `~/.local/bin/ocgnull` symlink points into `packages/cli/dist/`.

```sh
git clone https://github.com/tenignull/ocgnull.git
cd ocgnull
OCGNULL_BIN_DIR="$HOME/.local/bin" just install
```

To run the static and sandbox verification suite on the remote machine as well:

```sh
just check
```

## Verifying the remote binary

From your local machine, confirm that non-interactive SSH can locate and run `ocgnull` on `<host>`:

```sh
ssh <host> 'PATH="$HOME/.local/bin:$PATH"; command -v ocgnull && ocgnull --version'
```

## Connecting over SSH

### Browser interface via `ssh -L`

By default, `ocgnull` listens only on `127.0.0.1` (`ocgnull service start` defaults to port `49375` on local source builds, or `49374` on `prod` channel builds; `ocgnull serve` selects an available port unless `--port` is given).

1. Start the server on the remote host:
   ```sh
   # Managed background service (default 127.0.0.1:49375 on local builds, configurable via `ocgnull service set port <port>`):
   ocgnull service start
   ocgnull pair

   # Or run in the foreground for a single workspace:
   ocgnull serve --hostname 127.0.0.1 --port 49375
   # In a second remote shell:
   ocgnull --server http://127.0.0.1:49375 pair
   ```
   `ocgnull pair` outputs a short-lived single-use `/auth/connect/<code>` URL and the corresponding `ssh -L` command.
2. Forward the loopback port from your local machine:
   ```sh
   ssh -N -L 49375:127.0.0.1:49375 <host>
   ```
   If port `49375` is already occupied locally, choose a different local port (such as `-L 14975:127.0.0.1:49375`) and adjust the port in the pairing link.
3. Open the pairing URL in your local browser. Pairing links are single-use credentials and expire after a few minutes.

### Interactive terminal UI over SSH

```sh
ssh -t <host> 'PATH="$HOME/.local/bin:$PATH" ocgnull /path/to/project'
```

Pass `--standalone` to run an isolated per-invocation server instead of sharing the remote background service (`ocgnull service status`). Terminals that support CSI Mode 2031 appearance notifications automatically update light and dark themes over SSH.

### Local CLI attached to a forwarded remote server (`--server`)

Server-backed CLI subcommands (`ocgnull`, `ocgnull run`, `ocgnull pair`, `ocgnull models`) accept `--server <url>`.

Each server boot generates a fresh session password stored in the remote host's `0600` service registration file (`${OCGNULL_HOME:-$HOME/.ocgnull}/state/service-local.json` on local builds, `state/service.json` on `prod` builds, or the foreground registration file for `ocgnull serve`). Pass that password via `OCGNULL_PASSWORD` rather than command-line flags when connecting a local client over a tunnel:

```sh
# 1. Forward the remote loopback port:
ssh -N -L 49375:127.0.0.1:49375 <host>

# 2. Connect with the remote server's current session password:
OCGNULL_PASSWORD="<remote-boot-password>" ocgnull --server http://127.0.0.1:49375
```

Avoid storing `OCGNULL_PASSWORD` in shell history or shared files. For interactive terminal work, running `ocgnull` directly over `ssh -t <host>` avoids copying the password off the remote machine.

## Profiles and egress settings on remote hosts

- **Profile directory:** Set `OCGNULL_HOME` before starting the server or CLI (default `~/.ocgnull`). Configuration, registration state, credentials, and sessions stay inside that directory.
- **Strict egress filtering:** Set `OCGNULL_STRICT_EGRESS=1` and `OCGNULL_ALLOWED_EGRESS_HOSTS` in the remote server environment before launch (`ocgnull service set env ...` or exported before `ocgnull serve`). Blocked requests return `ERR_OCGNULL_EGRESS_BLOCKED`.

## Troubleshooting

- **`Remote access tunnels are permanently disabled in ocgnull`:**
  Expected when invoking `ocgnull pair --remote` or `ocgnull service set remote true`. Forward the port with `ssh -L` instead.
- **`Server at http://127.0.0.1:<port> requires a password; set OCGNULL_PASSWORD`:**
  The local CLI cannot read a registration file on another machine. Export `OCGNULL_PASSWORD` from the remote server's active registration, or run `ocgnull` directly inside `ssh -t <host>`.
- **Client/server version mismatch warning:**
  Build both local and remote checkouts from the same commit (`just build`) and restart the remote service (`ocgnull service restart`).
- **`Managed service port 49375 on 127.0.0.1 is already in use`:**
  Configure another port with `ocgnull service set port <port>` and restart (`ocgnull service start`).
- **`ocgnull: command not found` in non-interactive SSH:**
  Non-interactive shells often exclude `~/.local/bin` from `$PATH`. Prepend `PATH="$HOME/.local/bin:$PATH"` or call `"$HOME/.local/bin/ocgnull"` directly.
