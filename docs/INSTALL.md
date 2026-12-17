# Installing and building `ocgnull` from source

`ocgnull` is distributed strictly as source code, with no prebuilt release binaries, published npm packages, package-manager formulas, or automatic updaters. Every installation is compiled locally from a Git checkout.

The build produces a single standalone Bun executable bundling the OpenTUI terminal interface, local HTTP/WebSocket server, and SolidJS web assets (`packages/cli/dist/cli-<os>-<arch>/bin/ocgnull`). On macOS, it also compiles a native Cocoa/WKWebView application bundle (`packages/cli/dist/ocgnull.app`) without Electron.

## 1. Prerequisites

Install the toolchain below before cloning the repository. The CLI and macOS app embed the Bun runtime. After a [Bun security update](https://bun.com/blog/bun-v1.4.5), rerun `just install` and replace any installed copies with the newly built versions.

### All platforms
- Git and Bash
- `just` **1.59.0**
- Bun **1.4.5**
- Node.js **22.24.0** (CI), **24.24.0**, or **26.15.0**. Use these versions or newer security patches on the same release line.
- Python 3
- ripgrep (`rg`) on `PATH` (builds pass `--skip-ripgrep` and never download binaries)
- Network access during `just install` for `bun install --frozen-lockfile --ignore-scripts`

### macOS (targets macOS 14 or later)
- Xcode Command Line Tools (`xcode-select --install`, providing `clang`, `strip`, `codesign`, `xcrun actool`, `qlmanage`, `sips`, `iconutil`)
- `sandbox-exec`

### Linux
- GCC, `iproute2`, `util-linux`, `strace`, `python3`, `unzip`
- Agents run local searches through `/usr/bin/bwrap` with `--ro-bind-fd`. Install a version of `bubblewrap` with that option and enable unprivileged user namespaces. If the sandbox is unavailable, use the workspace read tool.
- Unprivileged user and network namespace support (`unshare -Urn`) for `just test-egress` (or `OCGNULL_ALLOW_SUDO_NETNS=1` on CI runners where unprivileged user namespaces are disabled and `sudo` netns is allowed)
- On Debian or Ubuntu:
  ```sh
  sudo apt-get update
  sudo apt-get install -y gcc iproute2 strace util-linux python3 unzip ripgrep bubblewrap
  ```

## 2. Building from source

Clone the repository and run the install, build, and check recipes from the repository root:

```sh
git clone https://github.com/heuraxiom/ocgnull.git
cd ocgnull
just install
just check
```

Recipe overview:
- `just install` runs `bun install --frozen-lockfile --ignore-scripts`, compiles the SolidJS web UI and standalone executable (`bun run build`, invoking `packages/cli/script/build.ts --single --skip-install --skip-ripgrep`), builds `packages/cli/dist/ocgnull.app` on macOS (`node scripts/build-macos-app.mjs`), verifies the compiled CLI binary is executable, and optionally links the CLI or copies the macOS `.app` when destination environment variables are set.
- `just build` verifies workspace dependencies are installed (`packages/app/node_modules/.bin/vite`), runs `bun run build`, and rebuilds `packages/cli/dist/ocgnull.app` on macOS.
- `just check` runs `just build`, `just audit-privacy`, and `just test-egress` (`OCGNULL_REQUIRE_OS_SANDBOX=1 node scripts/test-egress.mjs`) in order.

### Optional CLI link and macOS app copy

By default, the build outputs stay in the checkout. Package managers and compilers can use external caches and temporary directories. Set unused destination directories before running `just install` to link the CLI onto `PATH` or copy the macOS `.app`:

```sh
OCGNULL_BIN_DIR="$HOME/.local/bin" \
OCGNULL_APP_INSTALL_DIR="$HOME/Applications" \
just install
```

Supported install variables:
- `OCGNULL_BIN_DIR` — symlinks `"$OCGNULL_BIN_DIR/ocgnull"` to `"$PWD/packages/cli/dist/cli-<os>-<arch>/bin/ocgnull"`. Refuses to overwrite an existing file or different symlink. Keep the checkout in place while the symlink is active.
- `OCGNULL_APP_INSTALL_DIR` (macOS only) — stages, verifies `codesign`, and copies `packages/cli/dist/ocgnull.app` to `"$OCGNULL_APP_INSTALL_DIR/ocgnull.app"`. Refuses to overwrite an existing path or dangling symlink. Because the standalone executable is copied into `Contents/Helpers/ocgnull`, the `.app` bundle is self-contained.
- `OCGNULL_SKIP_APP_INSTALL=1` — skips copying the macOS `.app` even when `OCGNULL_APP_INSTALL_DIR` is set.
- `OCGNULL_CODESIGN_IDENTITY` — optional macOS signing identity (defaults to `-` ad-hoc signing).
- `OCGNULL_ALLOW_SUDO_NETNS=1` — optional Linux fallback for `just test-egress` when unprivileged user namespaces are unavailable.

## 3. Built artifacts and launch

| Surface | Output path | Launch command |
| :--- | :--- | :--- |
| Standalone CLI / server / TUI | `packages/cli/dist/cli-<os>-<arch>/bin/ocgnull` | `ocgnull --standalone` or `ocgnull serve` |
| macOS Cocoa/WKWebView `.app` | `packages/cli/dist/ocgnull.app` | `open packages/cli/dist/ocgnull.app` |

`<os>` is `darwin` or `linux`; `<arch>` is `arm64` or `x64`.

Quick launch from the checkout root:

```sh
target="$(node -p 'process.platform + "-" + process.arch')"
export PATH="$PWD/packages/cli/dist/cli-$target/bin:$PATH"
ocgnull --version
# Standalone terminal session:
ocgnull --standalone
# Browser workspace (run the printed pairing command in a second terminal):
ocgnull serve
# Native macOS app:
if [ "$(uname -s)" = Darwin ]; then open packages/cli/dist/ocgnull.app; fi
```

Runtime profile and egress variables:
- `OCGNULL_HOME` — isolated profile directory (default: `~/.ocgnull`). Use a fresh temporary directory when testing.
- `OCGNULL_STRICT_EGRESS=1` — restricts covered network calls to loopback and allowlisted hosts.
- `OCGNULL_ALLOWED_EGRESS_HOSTS` — comma-separated allowlist of hostnames or suffixes.
- `ERR_OCGNULL_EGRESS_BLOCKED` — structured error code returned when a request is denied.

## 4. Verification

Run these checks after building or updating:

```sh
just check
target="$(node -p 'process.platform + "-" + process.arch')"
"packages/cli/dist/cli-$target/bin/ocgnull" --version
```

On macOS, verify the signed application bundle and run the native shell self-test:

```sh
test -x packages/cli/dist/ocgnull.app/Contents/MacOS/ocgnull-app
codesign --verify --deep --strict packages/cli/dist/ocgnull.app
packages/cli/dist/ocgnull.app/Contents/MacOS/ocgnull-app --self-test
```

*(If you copied the bundle via `OCGNULL_APP_INSTALL_DIR`, also run `codesign --verify --deep --strict "$OCGNULL_APP_INSTALL_DIR/ocgnull.app"`.)*

Individual verification recipes:
- `just audit-privacy` — static manifest, lockfile, dependency, color, locale, and built-asset checks.
- `just test-egress` — runtime egress filter and OS-sandbox (`sandbox-exec` / `unshare -Urn`) verification.

## 5. Updating and rebuilding

Pull new source commits and rebuild locally:

```sh
git pull --ff-only
just install
just check
```

If `bun.lock` has not changed, `just build` rebuilds the SolidJS web bundle, standalone CLI executable, and (on macOS) `packages/cli/dist/ocgnull.app` without re-running `bun install`.

To replace a previously copied bundle in `OCGNULL_APP_INSTALL_DIR` on macOS, quit the app, delete the previous copy, and reinstall:

```sh
rm -rf "$OCGNULL_APP_INSTALL_DIR/ocgnull.app"
OCGNULL_APP_INSTALL_DIR="$OCGNULL_APP_INSTALL_DIR" node scripts/build-macos-app.mjs --install
```

## 6. Uninstalling

`ocgnull` does not modify shell startup files, system Keychain items, or LaunchAgents. To remove it:

1. Quit `ocgnull.app` and stop any background service (`ocgnull service status`, `ocgnull service stop`).
2. Remove any CLI symlink created via `OCGNULL_BIN_DIR`:
   ```sh
   rm -f "${OCGNULL_BIN_DIR:-$HOME/.local/bin}/ocgnull"
   ```
3. Remove any copied macOS `.app` bundle (for example `"$OCGNULL_APP_INSTALL_DIR/ocgnull.app"`).
4. Delete the cloned `ocgnull` directory.
5. Optionally remove profile data and session history (default `~/.ocgnull`, or `$OCGNULL_HOME`):
   ```sh
   rm -rf "${OCGNULL_HOME:-$HOME/.ocgnull}"
   ```

## 7. Troubleshooting

- **`Missing workspace dependencies. Run 'just install' first.`:** `just build` expects `packages/app/node_modules/.bin/vite`. Run `just install` first on a fresh clone.
- **Bun version mismatch:** `packageManager` is pinned to `bun@1.4.5`. Confirm `bun --version` prints `1.4.5`.
- **`Refusing to overwrite ...` during `just install`:** `OCGNULL_BIN_DIR` and `OCGNULL_APP_INSTALL_DIR` refuse to clobber existing targets. Remove the old symlink or `.app` bundle first, or pick an unused directory.
- **Missing `rg` at runtime:** `just build` passes `--skip-ripgrep` so no binary is downloaded during compilation. Install `ripgrep` through your system package manager so `rg` is available on `PATH`.
- **`just test-egress` fails on Linux with user-namespace errors:** `just test-egress` sets `OCGNULL_REQUIRE_OS_SANDBOX=1` and uses `unshare -Urn`, `iproute2`, and `strace`. On Linux environments that disallow unprivileged user namespaces, retry with `OCGNULL_ALLOW_SUDO_NETNS=1 just test-egress` if `sudo` network namespaces are permitted.

## 8. Workspace configuration

Workspace files may select models by ID. Define providers and identities in
trusted configuration such as `$OCGNULL_HOME/config/ocgnull.json`. To opt in to an
external instruction file, add its absolute path to the `instructions` array in
that trusted file. Workspace instructions are confined to the workspace.

Configure agent permissions, request headers and request bodies in trusted
configuration. Workspace agent files can add restrictions. They cannot grant
tools, change the default agent or override request options. A workspace
`ask` rule is treated as `deny` to preserve trusted denials. Explore only
offers workspace reads and searches, including when a parent session grants
other tools.

Project formatters and MCP servers require individual approval. Review the
entire definition before adding it to `$OCGNULL_HOME/config/project-approvals.json`
(default `~/.ocgnull/config/project-approvals.json`). Keep this file outside
the checkout. Use the canonical absolute workspace directory, the relative
source file, the setting name and the complete normalized definition.

The formatter sandbox uses `PATH=/usr/bin:/bin` on Linux and
`PATH=/usr/bin:/bin:/opt/homebrew/bin` on macOS. It does not inherit your
shell's search path. Use the same absolute executable path in the workspace
definition and its approval. On Linux, check `realpath "$(command -v gofmt)"`
and use a trusted installation under `/usr` or `/bin` that the sandbox can
read. A symlink through `/etc/alternatives` will fail inside the sandbox.
If the command cannot start, the save can finish without formatting.

For example, if Go is installed in `/usr/local/go`, put this formatter in
`/work/example/ocgnull.json`.

```json
{
  "formatter": {
    "format-go": { "command": ["/usr/local/go/bin/gofmt", "-w", "$FILE"], "extensions": [".go"] }
  }
}
```

The following approval file includes the matching formatter and a separate
MCP example. Include only the entries you have reviewed.

```json
[
  {
    "workspace": "/work/example",
    "source": "ocgnull.json",
    "kind": "formatter",
    "name": "format-go",
    "definition": { "command": ["/usr/local/go/bin/gofmt", "-w", "$FILE"], "extensions": [".go"] }
  },
  {
    "workspace": "/work/example",
    "source": ".ocgnull/ocgnull.json",
    "kind": "mcp",
    "name": "local-tools",
    "definition": { "type": "local", "command": ["/usr/local/bin/tools"] }
  }
]
```

Changing any of those fields requires a new approval. Remove an entry to
revoke approval and restart to apply changes immediately. Trusted MCP names
take precedence. Approve only trusted executables and arguments, since
approval checks the definition and does not pin executable contents.

### Formatter selection and fallback

Formatters match the extension of the requested filename, including its
case. A move uses the destination name. If `notes.md` is a symbolic link
to `body.txt`, the `.md` rules apply. Both names require permission.
A project formatter receives a disposable `.md` copy only when the target
is inside the approved workspace. A trusted formatter receives the verified
path to `body.txt` as `$FILE`. Only trusted formatters can run for local
files outside the workspace. Neither kind runs for a remote file.

**Approving a project formatter can change the first choice.** For local
workspace files, Write, Edit and Patch consider enabled formatters that
match the extension in this order.

1. Built-ins enabled by trusted configuration. A trusted override of a
   built-in keeps its place.
2. Approved project formatters with names distinct from built-ins.
3. Custom trusted formatters with names distinct from built-ins, including
   those in global configuration.

An explicit trusted name is reserved even when disabled. An approved
project formatter that shares a built-in name can take the built-in's
place if trusted configuration has no explicit entry for that name.
If the effective trusted setting is `"formatter": false`, the trusted list
is disabled. Project approvals still apply.

For example, if no enabled built-in matches `.go`, approving `format-go`
can displace a working global `my-go` formatter. The first valid project
result wins, even if the text is unchanged or empty. In that case,
`my-go` never runs. To keep `my-go` first, withhold or revoke the competing
project approval. To select `format-go`, check its executable path and
use a distinct name. If the built-in `gofmt` takes precedence, merge
`"gofmt": { "disabled": true }` into the `formatter` object in
`$OCGNULL_HOME/config/ocgnull.json`.

If a project command fails to start or exits unsuccessfully, ocgnull tries
the next match while the file remains unchanged. Once an enabled trusted
formatter is selected, the file is saved first. If that command fails to
start or exits unsuccessfully, only later trusted matches can run, after
the file is verified. This intentionally removes the previous fallback
to project commands after a save. If all commands fail, the save can
finish without formatting. A missing or invalid replacement causes an
error. Inspect the current file before retrying.

Project formatters receive only a disposable copy of the proposed text,
up to 8 MiB. They never run against the saved file.
The approved save writes the result once, preserving the existing file's inode
and access rules. If the file changes during formatting, review the current
contents before retrying the edit.
Use a system command with `$FILE` and explicit extensions. Linux requires
Bubblewrap at `/usr/bin/bwrap` with user namespaces enabled. macOS uses
`sandbox-exec`. Only `LANG`, `LC_ALL`, `NO_COLOR` and `FORCE_COLOR` may be
specified as environment overrides. If isolation is unavailable, the file
is saved without the project formatter.

### Recovering a partially applied patch

Patch applies file operations in order. It runs project formatting, when
selected, before saving the last change to each file. For local files,
Patch checks for changes during project formatting and checks a move's
source before saving the destination and again before removing the source.
If it detects a conflict, Patch stops. A destination already saved and any
earlier changes stay in place. Later operations do not run.

These checks and the filesystem operations are separate. Avoid editing
either path while a move is in progress. Remote filesystems may provide
different conflict checks. Each completed move appears as
`source -> destination` in the progress report and counts as one operation.

When Patch reports a hunk number, count file-operation sections from one.
Each `*** Add File`, `*** Update File` or `*** Delete File` starts a new
section, even for a repeated path. A `*** Move to` line and all `@@` blocks
belong to their update section. For example, suppose a patch starts with
two updates. Even if the first update has two `@@` blocks, a conflict in
the second update reports **hunk 2**. Find it at the second
`*** Update File` header.

Do not replay the original patch. Inspect the stopped operation and the
reported completed paths, including both names of any move. Compare the
current files with the intended result, preserve concurrent edits, and
build a new patch containing only the changes still needed. Review its diff
before approving it.

### Recovering an interrupted video export

A video can finish generating even if a workspace copy fails. Check the
job result for saved paths and errors. Keep the original files, job ID
and session ID. **Retry recovery within 24 hours of generation finishing.**
After that, the job ID stops resolving, even if the videos are still in
the blob store. Restarting the server does not extend this deadline.

After a restart, the worker needs **read permission** for each existing
destination you specified, including numbered outputs. It compares the
file with the generated bytes before accepting a complete copy or
repairing a partial one. Edit permission alone is insufficient. A denied
or declined read leaves that file untouched and unverified. The job reports
the failure and continues with independent copies.

New local outputs require hard links. The worker stages the bytes beside
the destination and refuses to replace a file created in the meantime.
Staging files and newly published videos are private to the worker's user
account. On Windows the volume must support a protected access control
list. Check permissions before sharing a new video with other accounts.

An abrupt stop can leave a hidden staging file, possibly a second link
to a completed video. Check any staging path in the result after the job
ends. Verify ownership and the saved video before removing a leftover
link. Do not edit or truncate it, as that could change the saved video.

An approved overwrite can leave partial contents. Automatic repair needs
a matching file identity, stable creation time, a matching content prefix
and current edit permission. Avoid concurrent edits. If the worker cannot
verify the file, including on a remote filesystem, preserve it and recover
to a new destination.

For manual recovery, use the same server's authenticated experimental API.

1. Within the deadline, use `GET /api/experimental/generate/video/{id}`
   and record each completed video's ID from `data.blobs[].id`.
2. After expiry, if you lack a blob ID, use
   `GET /api/experimental/blob?sessionID={sessionID}&mime=video%2F`.
   Match entries in `data` by creation time, size and name when present.
   For more results, pass `cursor.next` as the next request's `cursor`.
3. Download each retained video with
   `GET /api/experimental/blob/{blobID}/content` to a new file.
   Verify the bytes and keep the original until recovery is complete.
   Deleted blobs are unavailable through this API.
