## API

The server exposes a local loopback HTTP API.

Use your built-in tools first (including `tools.local.*` and other Code Mode
namespaces in `search(...)`). Only fall back to `fetch("local:///api/...")`
for things they do not cover. It reaches the local server,
already signed in, and uses the session's directory. `current` in place of a
session ID names the calling session:

```js
const session = await (await fetch("local:///api/session/current")).json()
```

Read `skill://app-reference/api.md` for the available endpoints, then the file it
points to for the group you need.
