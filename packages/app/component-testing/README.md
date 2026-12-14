# Component tests

The app and session UI suites share Playwright fixtures. To run them, start a compatible component lab separately on the same machine. The lab must serve the source modules through Vite and mount the requested fixture under `#lab-root`. This repository does not ship the lab server.

The fixtures use `http://127.0.0.1:6006` by default. To use a different local port, set `PLAYWRIGHT_LAB_PORT` or specify a loopback HTTP address in `PLAYWRIGHT_LAB_URL`. Run `bun run test:components` from either package. To list the tests without starting a browser, run `bun run test:components --list --reporter=list`.
