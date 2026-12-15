# Security Policy

## Reporting a vulnerability or unexpected network activity

Report security issues, unintended data disclosure, or unexpected outbound connections privately via GitHub's [Private Vulnerability Reporting (PVR)](https://github.com/tenignull/ocgnull/security/advisories/new) form. Public issues and pull requests are disabled on this repository.

**Text-only reporting rule:** Submit plain text only. Reports containing external links, images, file attachments, or binaries will not be opened.

Include:
- Exact Git commit SHA (verify with `git verify-commit HEAD` against SSH signing key fingerprint `SHA256:yJPC2aYXhYq53vJzoT/TAvcXEIQxAEfV1hEb5jPm0Fs`), operating system, and affected surface (CLI, TUI, server, web UI, or macOS app)
- Minimal reproduction steps using a synthetic workspace
- Expected vs. observed behavior

Omit real API keys, session transcripts, personal filesystem paths, or raw packet captures from reports. If credentials may have been exposed, rotate them immediately with the relevant provider.

## Source verification

`ocgnull` is distributed strictly as source code from `https://github.com/tenignull/ocgnull`. Always verify commits and tags with `git verify-commit` / `git verify-tag` against `SHA256:yJPC2aYXhYq53vJzoT/TAvcXEIQxAEfV1hEb5jPm0Fs` rather than downloading unsigned `/archive/*.tar.gz` tarballs.

### Verify a fresh clone

Check the fingerprint above against a trusted copy obtained independently of this checkout. From the repository root, run the following in a POSIX shell with Git and OpenSSH installed. The temporary file applies only to these signature checks.

```sh
(
  set -eu
  signer="$(mktemp)"
  trap 'rm -f "$signer"' EXIT
  key='ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIIw/7uK1dRV5AJ9UHjxkVf4gKY8aUpnMCKWMz2HJaOJ5'
  printf '%s\n' "$key" | ssh-keygen -lf - | grep -F 'SHA256:yJPC2aYXhYq53vJzoT/TAvcXEIQxAEfV1hEb5jPm0Fs'
  printf 'tenignull %s\n' "$key" > "$signer"
  git -c gpg.ssh.allowedSignersFile="$signer" verify-tag ocgnull-baseline
  git -c gpg.ssh.allowedSignersFile="$signer" verify-commit HEAD
  git merge-base --is-ancestor ocgnull-baseline HEAD
)
```

The baseline tag authenticates the starting revision. Check the current commit separately before building. Stop if any check fails.

## Operational guidance

- **Profile isolation:** Use a dedicated `OCGNULL_HOME` for untrusted experiments and protect permissions on your default `~/.ocgnull` directory, which holds configuration, history, and credentials.
- **Untrusted repositories:** Treat workspace files, tool output, and model responses as untrusted input. Keep `OCGNULL_ALLOW_PROJECT_PLUGINS` and `OCGNULL_ALLOW_REMOTE_CONFIG_URLS` disabled unless you have audited the workspace.
- **Local servers and pairing links:** Keep HTTP/WebSocket listeners bound to `127.0.0.1`. Protect one-time pairing links and the resulting session cookies. A browser can retain the cookie for up to 400 days. The server accepts a signed session until its password changes, even if the cookie has expired. Restart a server that uses a random per-boot password to revoke sessions. For remote access, use an authenticated SSH tunnel.
- **Subprocess and provider scope:** Built-in egress filtering covers instrumented runtime transports; external CLIs, tools, and MCP servers may open their own connections. See [PRIVACY_AUDIT.md](PRIVACY_AUDIT.md) for details.
