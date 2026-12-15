import { expect } from "bun:test"
import crypto from "node:crypto"
import http from "node:http"
import net from "node:net"
import { Effect } from "effect"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { startServer } from "./fixture/server"

function rawRequest(
  base: string,
  method: string,
  urlPath: string,
  headers: Record<string, string>,
  body?: string,
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  const url = new URL(base)
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: url.hostname,
        port: Number(url.port),
        method,
        path: urlPath,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on("data", (chunk) => chunks.push(chunk))
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        )
      },
    )
    req.on("error", reject)
    if (body) req.write(body)
    req.end()
  })
}

function rawWsUpgrade(
  base: string,
  urlPath: string,
  headers: Record<string, string>,
): Promise<{ status: number; rawHeaders: string }> {
  const url = new URL(base)
  return new Promise((resolve, reject) => {
    const sock = net.connect(Number(url.port), url.hostname, () => {
      const key = crypto.randomBytes(16).toString("base64")
      const lines = [
        `GET ${urlPath} HTTP/1.1`,
        ...Object.entries({
          Connection: "Upgrade",
          Upgrade: "websocket",
          "Sec-WebSocket-Version": "13",
          "Sec-WebSocket-Key": key,
          ...headers,
        }).map(([k, v]) => `${k}: ${v}`),
        "",
        "",
      ]
      sock.write(lines.join("\r\n"))
    })
    let buf = ""
    sock.on("data", (chunk) => {
      buf += chunk.toString("utf8")
      const idx = buf.indexOf("\r\n\r\n")
      if (idx !== -1) {
        const head = buf.slice(0, idx)
        const firstLine = head.split("\r\n")[0] ?? ""
        const status = Number(firstLine.split(" ")[1] ?? 0)
        sock.destroy()
        resolve({ status, rawHeaders: head })
      }
    })
    sock.on("error", reject)
    setTimeout(() => {
      sock.destroy()
      reject(new Error("WebSocket upgrade probe timed out"))
    }, 5000)
  })
}

it.live(
  "blocks loopback DNS rebinding, enforces pairing cookie flags + replay protection, and validates WebSocket origins and ticket single-use",
  () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped("ocgnull-loopback-sec-")
      const server = yield* startServer(tmp.path)
      const parsed = new URL(server.base)
      const port = parsed.port
      const loopbackHost = `127.0.0.1:${port}`
      const loopbackOrigin = `http://${loopbackHost}`

      // 1. Forged Host (DNS rebinding) + matching evil Origin must be rejected even with Basic auth.
      const rebind = yield* Effect.promise(() =>
        rawRequest(server.base, "GET", "/api/info", {
          Host: `evil.com:${port}`,
          Origin: `http://evil.com:${port}`,
          ...server.headers,
        }),
      )
      expect(rebind.status).toBe(403)

      const forgedHostNoOrigin = yield* Effect.promise(() =>
        rawRequest(server.base, "GET", "/api/info", {
          Host: `evil.com:${port}`,
          ...server.headers,
        }),
      )
      expect(forgedHostNoOrigin.status).toBe(403)

      // 2. Legacy upstream username is rejected.
      const wrongUsername = yield* Effect.promise(() =>
        rawRequest(server.base, "GET", "/api/info", {
          Host: loopbackHost,
          Authorization: `Basic ${Buffer.from("opencode:secret").toString("base64")}`,
        }),
      )
      expect(wrongUsername.status).toBe(401)

      // 3. Pairing mint -> one-time cookie handoff -> replay rejected -> evil Origin rejected.
      const pairRes = yield* Effect.promise(() =>
        rawRequest(server.base, "POST", "/api/pair", {
          Host: loopbackHost,
          ...server.headers,
        }),
      )
      expect(pairRes.status).toBe(200)
      const { code } = JSON.parse(pairRes.body) as { code: string }
      expect(code.length).toBeGreaterThan(0)

      const connectFirst = yield* Effect.promise(() =>
        rawRequest(server.base, "GET", `/auth/connect/${code}`, {
          Host: loopbackHost,
          Accept: "text/html",
        }),
      )
      expect(connectFirst.status).toBe(302)
      const setCookies = connectFirst.headers["set-cookie"] ?? []
      const cookieHeader = Array.isArray(setCookies) ? setCookies.join("; ") : String(setCookies)
      expect(cookieHeader).toContain(`ocgnull_session_${port}=`)
      expect(cookieHeader.toLowerCase()).toContain("httponly")
      expect(cookieHeader.toLowerCase()).toContain("samesite=strict")

      const connectReplayHtml = yield* Effect.promise(() =>
        rawRequest(server.base, "GET", `/auth/connect/${code}`, {
          Host: loopbackHost,
          Accept: "text/html",
        }),
      )
      expect(connectReplayHtml.status).toBe(401)

      const connectReplayJson = yield* Effect.promise(() =>
        rawRequest(server.base, "GET", `/auth/connect/${code}`, {
          Host: loopbackHost,
          Accept: "application/json",
        }),
      )
      expect(connectReplayJson.status).toBe(401)

      const sessionCookie = cookieHeader.split(";")[0]!
      const cookieAuthed = yield* Effect.promise(() =>
        rawRequest(server.base, "GET", "/api/info", {
          Host: loopbackHost,
          Cookie: sessionCookie,
        }),
      )
      expect(cookieAuthed.status).toBe(200)

      const cookieEvilOrigin = yield* Effect.promise(() =>
        rawRequest(server.base, "GET", "/api/info", {
          Host: loopbackHost,
          Cookie: sessionCookie,
          Origin: "http://evil.com",
        }),
      )
      // The site check runs before credentials are considered.
      expect(cookieEvilOrigin.status).toBe(403)

      // 4. PTY WebSocket origin validation & single-use ticket replay protection.
      const createPty = yield* Effect.promise(() =>
        rawRequest(
          server.base,
          "POST",
          `/api/pty?location[directory]=${encodeURIComponent(tmp.path)}`,
          {
            Host: loopbackHost,
            "Content-Type": "application/json",
            ...server.headers,
          },
          JSON.stringify({ command: "/bin/sh", args: ["-c", "sleep 2"] }),
        ),
      )
      expect(createPty.status).toBe(200)
      const ptyBody = JSON.parse(createPty.body) as { data?: { id?: string }; id?: string }
      const ptyID = ptyBody.data?.id ?? ptyBody.id
      expect(ptyID).toBeTruthy()

      const badTokenOrigin = yield* Effect.promise(() =>
        rawRequest(
          server.base,
          "POST",
          `/api/pty/${ptyID}/connect-token?location[directory]=${encodeURIComponent(tmp.path)}`,
          {
            Host: loopbackHost,
            Origin: "http://evil.com",
            "x-ocgnull-ticket": "1",
            ...server.headers,
          },
        ),
      )
      expect(badTokenOrigin.status).toBe(403)

      const goodToken = yield* Effect.promise(() =>
        rawRequest(
          server.base,
          "POST",
          `/api/pty/${ptyID}/connect-token?location[directory]=${encodeURIComponent(tmp.path)}`,
          {
            Host: loopbackHost,
            Origin: loopbackOrigin,
            "x-ocgnull-ticket": "1",
            ...server.headers,
          },
        ),
      )
      expect(goodToken.status).toBe(200)
      const tokenBody = JSON.parse(goodToken.body) as { data?: { ticket?: string }; ticket?: string }
      const ticket = tokenBody.data?.ticket ?? tokenBody.ticket
      expect(ticket).toBeTruthy()

      const connectPath = `/api/pty/${ptyID}/connect?location[directory]=${encodeURIComponent(tmp.path)}&ticket=${encodeURIComponent(ticket!)}`

      const wsEvilOrigin = yield* Effect.promise(() =>
        rawWsUpgrade(server.base, connectPath, {
          Host: loopbackHost,
          Origin: "http://evil.com",
        }),
      )
      expect(wsEvilOrigin.status).toBe(403)

      const wsDnsRebind = yield* Effect.promise(() =>
        rawWsUpgrade(server.base, connectPath, {
          Host: `evil.com:${port}`,
          Origin: `http://evil.com:${port}`,
        }),
      )
      expect(wsDnsRebind.status).toBe(403)

      const wsValid = yield* Effect.promise(() =>
        rawWsUpgrade(server.base, connectPath, {
          Host: loopbackHost,
          Origin: loopbackOrigin,
        }),
      )
      expect(wsValid.status).toBe(101)

      const wsReplay = yield* Effect.promise(() =>
        rawWsUpgrade(server.base, connectPath, {
          Host: loopbackHost,
          Origin: loopbackOrigin,
        }),
      )
      expect(wsReplay.status).toBe(403)
    }),
)
