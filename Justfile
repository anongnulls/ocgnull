set shell := ["bash", "-euo", "pipefail", "-c"]
set default-list := true

# Install locked dependencies and build locally. External destinations are optional.
install:
    #!/usr/bin/env bash
    set -euo pipefail
    bun install --frozen-lockfile --ignore-scripts
    if [[ "$(uname -s)" == Darwin && -n "${OCGNULL_APP_INSTALL_DIR:-}" && "${OCGNULL_SKIP_APP_INSTALL:-0}" != 1 ]]; then
        bun run build
        node scripts/build-macos-app.mjs --install
    else
        just build
    fi
    os="$(uname -s | tr '[:upper:]' '[:lower:]')"
    case "$(uname -m)" in
        x86_64|amd64) arch=x64 ;;
        aarch64|arm64) arch=arm64 ;;
        *) echo "Unsupported CPU architecture" >&2; exit 1 ;;
    esac
    cli="$PWD/packages/cli/dist/cli-${os}-${arch}/bin/ocgnull"
    test -x "$cli"
    if [[ -n "${OCGNULL_BIN_DIR:-}" ]]; then
        link="$OCGNULL_BIN_DIR/ocgnull"
        mkdir -p "$OCGNULL_BIN_DIR"
        if [[ ! -L "$link" || "$(readlink "$link")" != "$cli" ]]; then
            if [[ -e "$link" || -L "$link" ]]; then
                echo "Refusing to overwrite $link" >&2
                exit 1
            fi
            ln -s "$cli" "$link"
            echo "Linked $link to $cli"
        fi
    fi

# Rebuild the web UI, standalone executable and, on Darwin, the Mac app.
build:
    @if [ ! -x "packages/app/node_modules/.bin/vite" ]; then \
      echo "Missing workspace dependencies. Run 'just install' first." >&2; \
      exit 1; \
    fi
    bun run build
    @if [ "$(uname -s)" = "Darwin" ]; then node scripts/build-macos-app.mjs; fi

# Check source, dependencies, manifests and build output.
audit-privacy:
    node scripts/audit-privacy.mjs

# Run the platform sandbox and local transport tests.
test-egress:
    python3 -I scripts/test_runtime_fixture.py
    OCGNULL_REQUIRE_OS_SANDBOX=1 node scripts/test-egress.mjs

# Merge a release tag or full commit SHA for review.
sync-upstream ref:
    #!/usr/bin/env bash
    set -euo pipefail
    REF={{ quote(ref) }}
    if [[ "$REF" =~ ^[0-9a-fA-F]{40}$ ]]; then
      node scripts/sync-upstream.mjs --sha "$REF"
    else
      node scripts/sync-upstream.mjs "$REF"
    fi

# Run the build, static audit and runtime tests in order.
check: build audit-privacy test-egress
