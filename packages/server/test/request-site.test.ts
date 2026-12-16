import fs from "node:fs/promises"
import path from "node:path"
import { expect, test } from "bun:test"
import { Effect, Option } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import { ServerAuth } from "../src/auth"
import { authorizedRequest } from "../src/middleware/authorization"
import { RequestSite } from "../src/request-site"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { startServer } from "./fixture/server"

it.live("rejects API navigations and calls from other sites while other clients pass", () =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped()
    yield* Effect.promise(() => fs.writeFile(path.join(tmp.path, "page.html"), "<p>hi</p>"))
    const server = yield* startServer(path.join(tmp.path, "config"))
    const read = new URL("/api/fs/read/page.html", server.base)
    read.searchParams.set("location[directory]", tmp.path)
    const status = (url: URL | string, headers: Record<string, string>, method = "GET") =>
      Effect.promise(async () => {
        const response = await fetch(new URL(url, server.base), {
          method,
          headers: { ...server.headers, ...headers },
        })
        return response.status
      })
    const navigate = (site: string) => ({
      "sec-fetch-site": site,
      "sec-fetch-mode": "navigate",
      "sec-fetch-dest": "document",
    })

    // Native clients, same-origin pages and typed-in URLs.
    expect(yield* status(read, {})).toBe(200)
    expect(yield* status(read, navigate("same-origin"))).toBe(200)
    expect(yield* status(read, navigate("none"))).toBe(200)
    expect(yield* status(read, { "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors" })).toBe(200)

    // Another site opening an API URL as a page.
    expect(yield* status(read, navigate("cross-site"))).toBe(403)
    expect(yield* status(read, navigate("same-site"))).toBe(403)
    expect(yield* status("/api/path", navigate("cross-site"))).toBe(403)
    expect(yield* status("/api/path", navigate("cross-site"), "POST")).toBe(403)

    // Calls from other sites need an allowed origin; media elements send none.
    const cors = (origin: string) => ({ "sec-fetch-site": "cross-site", "sec-fetch-mode": "cors", origin })
    expect(yield* status(read, cors("https://app.opencode.ai"))).toBe(403)
    expect(yield* status(read, cors("oc://renderer"))).toBe(403)
    expect(yield* status(read, cors("http://localhost:3000"))).toBe(403)
    expect(yield* status(read, cors("https://example.com"))).toBe(403)
    expect(yield* status("/api/path", cors("null"), "POST")).toBe(403)
    expect(yield* status(read, { "sec-fetch-site": "cross-site", "sec-fetch-mode": "cors" })).toBe(403)
    expect(
      yield* status(read, {
        "sec-fetch-site": "same-site",
        "sec-fetch-mode": "no-cors",
        "sec-fetch-dest": "image",
        cookie: "ocgnull_session=abc",
      }),
    ).toBe(403)
    expect(
      yield* status(
        "/api/path",
        { "sec-fetch-site": "cross-site", "sec-fetch-mode": "no-cors", origin: "https://example.com" },
        "POST",
      ),
    ).toBe(403)
    expect(
      yield* status(read, { "sec-fetch-site": "cross-site", "sec-fetch-mode": "no-cors", "sec-fetch-dest": "video" }),
    ).toBe(403)

    // Pairing links and artifact pages are opened from elsewhere on purpose.
    expect(yield* status("/auth/connect/expired", { ...navigate("cross-site"), accept: "text/html" })).toBe(401)
    const artifact = new URL("/api/experimental/artifacts/art_missing/view/", server.base)
    artifact.searchParams.set("location[directory]", tmp.path)
    const opened = yield* Effect.promise(() =>
      fetch(artifact, { headers: { ...server.headers, ...navigate("cross-site") } }).then((response) =>
        response.json(),
      ),
    )
    expect(opened.message).not.toBe("Cross-site requests to the API are not allowed")
  }),
)

test("RequestSite rejects duplicate slashes, case/percent-encoding variants, and traversal into artifact views without throwing", () => {
  const crossSiteNav = {
    "sec-fetch-site": "cross-site",
    "sec-fetch-mode": "navigate",
    "sec-fetch-dest": "document",
  }
  const check = (url: string, headers: Record<string, string> = crossSiteNav) =>
    RequestSite.rejected({ url, headers, method: "GET" } as unknown as HttpServerRequest.HttpServerRequest)

  expect(check("//api/experimental/machine/file/read")).toBe(true)
  expect(check("///api//path")).toBe(true)
  expect(check("/API/path")).toBe(true)
  expect(check("/%61pi/path")).toBe(true)
  expect(check("/api;foo=1")).toBe(true)
  expect(check("/api/fs/read/../../../api/experimental/artifacts/art_1/view/")).toBe(true)
  expect(check("//a:b/api/info")).toBe(false)
  expect(check("/api/experimental/artifacts/art_1/view/")).toBe(false)
  expect(
    RequestSite.rejected(
      { url: "/api/info", headers: { host: "evil.com:4096", origin: "http://evil.com:4096" } } as unknown as HttpServerRequest.HttpServerRequest,
      { loopbackHostOnly: true },
    ),
  ).toBe(true)
})

test("checks origins before dispatch even without reliable Fetch Metadata", async () => {
  const host = "service.example"
  const base = `https://${host}`
  const config = ServerAuth.Config.of({ username: "test", password: Option.some("fixture") })
  const cookie = `${ServerAuth.sessionCookieName(host)}=${ServerAuth.issueSession(config)}`
  let calls = 0
  const app = RequestSite.middleware({ loopbackHostOnly: false })(
    Effect.sync(() => {
      calls++
      return HttpServerResponse.empty({ status: 204 })
    }),
  )
  const request = (headers: Record<string, string>, method = "POST") =>
    HttpServerRequest.fromWeb(
      new Request(`${base}/api/location/reload`, { method, headers: { host, cookie, ...headers } }),
    )
  const dispatch = (input: HttpServerRequest.HttpServerRequest) =>
    Effect.runPromise(app.pipe(Effect.provideService(HttpServerRequest.HttpServerRequest, input), Effect.scoped))

  for (const metadata of [undefined, "unknown", "none", "same-origin"]) {
    const input = request({
      origin: "https://other.example",
      ...(metadata === undefined ? {} : { "sec-fetch-site": metadata }),
    })
    expect((await dispatch(input)).status).toBe(403)
  }
  for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
    const input = request({}, method)
    expect((await dispatch(input)).status).toBe(403)
    expect(await Effect.runPromise(authorizedRequest(input, config))).toBe(false)
  }
  expect((await dispatch(request({ origin: "null" }))).status).toBe(403)
  const wrongScheme = request({ origin: "http://service.example" })
  expect((await dispatch(wrongScheme)).status).toBe(403)
  expect(await Effect.runPromise(authorizedRequest(wrongScheme, config))).toBe(false)
  expect(calls).toBe(0)
  const trusted = request({ origin: base })
  expect(await Effect.runPromise(authorizedRequest(trusted, config))).toBe(true)
  expect((await dispatch(trusted)).status).toBe(204)
  expect(calls).toBe(1)
})
