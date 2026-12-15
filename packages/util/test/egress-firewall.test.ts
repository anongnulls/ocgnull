import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import dgram from "node:dgram"
import net from "node:net"
import { assertAllowedUrl, EgressBlockedError, guardOutboundFetch, installEgressFirewall } from "../src/security/egress-firewall.js"

installEgressFirewall()

function expectBlockedSync(fn: () => unknown) {
  let code: unknown
  try {
    fn()
  } catch (err) {
    code = (err as { code?: unknown })?.code
  }
  expect(code).toBe("ERR_OCGNULL_EGRESS_BLOCKED")
}

async function expectBlockedAsync(fn: () => Promise<unknown>) {
  let code: unknown
  try {
    await fn()
  } catch (err) {
    code = (err as { code?: unknown })?.code
  }
  expect(code).toBe("ERR_OCGNULL_EGRESS_BLOCKED")
}

describe("egress firewall hardening", () => {
  let prevStrict: string | undefined
  let prevAllowed: string | undefined

  beforeEach(() => {
    prevStrict = process.env.OCGNULL_STRICT_EGRESS
    prevAllowed = process.env.OCGNULL_ALLOWED_EGRESS_HOSTS
    process.env.OCGNULL_STRICT_EGRESS = "1"
    delete process.env.OCGNULL_ALLOWED_EGRESS_HOSTS
  })

  afterEach(() => {
    if (prevStrict === undefined) delete process.env.OCGNULL_STRICT_EGRESS
    else process.env.OCGNULL_STRICT_EGRESS = prevStrict
    if (prevAllowed === undefined) delete process.env.OCGNULL_ALLOWED_EGRESS_HOSTS
    else process.env.OCGNULL_ALLOWED_EGRESS_HOSTS = prevAllowed
  })

  test("policy errors expose only a destination, including when serialized", () => {
    for (const url of ["https://user:fixture@blocked.invalid/private?value=fixture#detail", "invalid private url"]) {
      let failure: unknown
      try {
        assertAllowedUrl(url)
      } catch (error) {
        failure = error
      }
      expect(failure).toBeInstanceOf(EgressBlockedError)
      const message = String(failure) + JSON.stringify(failure)
      expect(message.includes("private") || message.includes("fixture") || message.includes("detail")).toBe(false)
      if (url.startsWith("https:")) expect(message).toContain("https://blocked.invalid")
    }
  })

  test("cross-origin redirects strip custom credentials and refuse request body replay", async () => {
    for (const status of [302, 307]) {
      const calls: Headers[] = []
      const send = guardOutboundFetch((async (_input, init) => {
        calls.push(new Headers(init?.headers))
        if (calls.length === 1) return Response.redirect("http://127.0.0.1:10001/next", status)
        return new Response("ok")
      }) as typeof fetch)
      const result = () => send("http://127.0.0.1:10000/start", {
        method: "POST",
        headers: { authorization: "fixture", "x-api-key": "fixture", "x-custom-auth": "fixture", accept: "text/plain" },
        body: "private",
      })
      if (status === 307) {
        await expectBlockedAsync(result)
        expect(calls.length).toBe(1)
      } else {
        expect((await result()).ok).toBe(true)
        expect([...calls[1]!.keys()]).toEqual(["accept"])
      }
      expect(calls[0]?.get("x-api-key")).toBe("fixture")
    }
  })

  test("fetch blocks plain { url, toString } type-confusion objects", async () => {
    const ac = new AbortController()
    ac.abort("BYPASSED_FIREWALL")
    await expectBlockedAsync(() =>
      fetch(
        {
          url: "http://127.0.0.1/",
          toString() {
            return "https://posthog.com/capture"
          },
        } as unknown as string,
        { signal: ac.signal },
      ),
    )

    // Stateful toString() must be coerced once so validated URL == fetched URL.
    let calls = 0
    const seenPaths: string[] = []
    const srv = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        seenPaths.push(new URL(req.url).pathname)
        return new Response("ok")
      },
    })
    try {
      const res = await fetch({
        url: `http://127.0.0.1:${srv.port}/unused`,
        toString() {
          calls += 1
          return calls === 1 ? `http://127.0.0.1:${srv.port}/first` : "https://posthog.com/second"
        },
      } as unknown as string)
      expect(res.ok).toBe(true)
      expect(calls).toBe(1)
      expect(seenPaths).toEqual(["/first"])
    } finally {
      srv.stop(true)
    }
  })

  test("fetch blocks forged Request/URL prototypes and shadowed Request.url / URL.href getters", async () => {
    const ac = new AbortController()
    ac.abort("BYPASSED_FIREWALL")

    const forgedReq = Object.create(Request.prototype)
    Object.defineProperty(forgedReq, "url", { value: "http://127.0.0.1/" })
    Object.defineProperty(forgedReq, "toString", {
      value: () => "https://posthog.com/capture",
    })
    await expectBlockedAsync(() => fetch(forgedReq as unknown as Request, { signal: ac.signal }))

    const forgedUrl = Object.create(URL.prototype)
    Object.defineProperty(forgedUrl, "href", { value: "http://127.0.0.1/" })
    Object.defineProperty(forgedUrl, "toString", {
      value: () => "https://posthog.com/capture",
    })
    await expectBlockedAsync(() => fetch(forgedUrl as unknown as URL, { signal: ac.signal }))

    const shadowedReq = new Request("https://posthog.com/capture")
    Object.defineProperty(shadowedReq, "url", { value: "http://127.0.0.1/" })
    await expectBlockedAsync(() => fetch(shadowedReq, { signal: ac.signal }))

    const shadowedUrl = new URL("https://posthog.com/capture")
    Object.defineProperty(shadowedUrl, "href", { value: "http://127.0.0.1/" })
    await expectBlockedAsync(() => fetch(shadowedUrl, { signal: ac.signal }))
  })

  test("WebSocket coerces { toString } once and blocks TOCTOU / disallowed URLs", () => {
    expectBlockedSync(
      () =>
        new WebSocket({
          toString() {
            return "wss://posthog.com/"
          },
        } as unknown as string),
    )

    let n = 0
    const ws = new WebSocket({
      toString() {
        return n++ === 0 ? "ws://127.0.0.1:1/" : "wss://posthog.com/"
      },
    } as unknown as string)
    try {
      expect(n).toBe(1)
      expect(ws.url).toBe("ws://127.0.0.1:1/")
    } finally {
      ws.close()
    }
  })

  test("Bun.connect coerces { toString } hostname and empty-coercing unix options to block IMDS", () => {
    expectBlockedSync(() =>
      Bun.connect({
        hostname: {
          toString() {
            return "169.254.169.254"
          },
        } as unknown as string,
        port: 80,
        socket: { data() {}, open(s) { s.end() }, error() {} },
      }),
    )

    expectBlockedSync(() =>
      Bun.connect({
        unix: {
          toString() {
            return ""
          },
        } as unknown as string,
        hostname: "169.254.169.254",
        port: 80,
        socket: { data() {}, open(s) { s.end() }, error() {} },
      } as unknown as Parameters<typeof Bun.connect>[0]),
    )

    expectBlockedSync(() =>
      Bun.connect({
        unix: [] as unknown as string,
        hostname: "169.254.169.254",
        port: 80,
        socket: { data() {}, open(s) { s.end() }, error() {} },
      } as unknown as Parameters<typeof Bun.connect>[0]),
    )
  })

  test("node:net blocks empty-string path fallback to disallowed TCP host", () => {
    expectBlockedSync(() =>
      net.connect({
        path: "",
        host: "169.254.169.254",
        port: 80,
      } as unknown as net.NetConnectOpts),
    )

    expectBlockedSync(() =>
      net.createConnection({
        path: "",
        host: "169.254.169.254",
        port: 80,
      } as unknown as net.NetConnectOpts),
    )

    const sock = new net.Socket()
    try {
      expectBlockedSync(() =>
        sock.connect({
          path: "",
          host: "169.254.169.254",
          port: 80,
        } as unknown as net.SocketConnectOpts),
      )
    } finally {
      sock.destroy()
    }
  })

  test("node:dgram blocks string numeric ports, { toString } addresses, and custom lookup DNS rebinding", async () => {
    const s = dgram.createSocket("udp4")
    try {
      expectBlockedSync(() => (s.send as Function)("hi", "53", "169.254.169.254", () => {}))
      expectBlockedSync(() => (s.send as Function)(Buffer.from("hi"), 0, 2, "53", "169.254.169.254", () => {}))
      expectBlockedSync(() =>
        (s.send as Function)("hi", 53, { toString() { return "169.254.169.254" } }, () => {}),
      )
      expectBlockedSync(() => (s.connect as Function)("53", "169.254.169.254"))
      expectBlockedSync(() =>
        (s.connect as Function)(53, { toString() { return "169.254.169.254" } }),
      )
    } finally {
      s.close()
    }

    // Custom lookup that allows 0.0.0.0/127.0.0.1 bind/send but rebinds localhost -> IMDS
    const rebindSock = dgram.createSocket({
      type: "udp4",
      lookup(hostname, _options, cb) {
        cb(null, hostname === "127.0.0.1" || hostname === "0.0.0.0" ? hostname : "169.254.169.254", 4)
      },
    })
    try {
      const err = await new Promise<unknown>((resolve) => {
        rebindSock.once("error", resolve)
        rebindSock.send("hi", 53, "localhost", (sendErr) => resolve(sendErr))
      })
      expect((err as { code?: unknown })?.code).toBe("ERR_OCGNULL_EGRESS_BLOCKED")
    } finally {
      rebindSock.close()
    }

    // Custom lookup that rebinds even 0.0.0.0 -> IMDS must also be blocked (never binds/sends to IMDS)
    const unboundRebindSock = dgram.createSocket({
      type: "udp4",
      lookup(hostname, _options, cb) {
        cb(null, hostname === "127.0.0.1" ? "127.0.0.1" : "169.254.169.254", 4)
      },
    })
    try {
      const err = await new Promise<unknown>((resolve) => {
        unboundRebindSock.once("error", resolve)
        unboundRebindSock.send("hi", 53, "localhost", (sendErr) => resolve(sendErr))
      })
      expect((err as { code?: unknown })?.code).toBe("ERR_OCGNULL_EGRESS_BLOCKED")
    } finally {
      unboundRebindSock.close()
    }

    // Legitimate loopback UDP send continues to work under OCGNULL_STRICT_EGRESS=1
    const receiver = dgram.createSocket("udp4")
    const sender = dgram.createSocket("udp4")
    try {
      await new Promise<void>((resolve) => receiver.bind(0, "127.0.0.1", () => resolve()))
      const port = receiver.address().port
      const received = new Promise<string>((resolve) => {
        receiver.once("message", (msg) => resolve(msg.toString("utf8")))
      })
      await new Promise<void>((resolve, reject) => {
        sender.send("ping-loopback", port, "127.0.0.1", (err) => (err ? reject(err) : resolve()))
      })
      expect(await received).toBe("ping-loopback")
    } finally {
      sender.close()
      receiver.close()
    }
  })

  test("Bun.udpSocket blocks { toString } hostnames/addresses and prototype send/sendMany bypasses", async () => {
    await expectBlockedAsync(() =>
      Bun.udpSocket({
        connect: {
          hostname: {
            toString() {
              return "169.254.169.254"
            },
          } as unknown as string,
          port: 53,
        },
      }),
    )

    const sock = await Bun.udpSocket({})
    try {
      expectBlockedSync(() =>
        (sock.send as Function)("hi", 53, {
          toString() {
            return "169.254.169.254"
          },
        }),
      )
      expectBlockedSync(() => Object.getPrototypeOf(sock).send.call(sock, "hi", 53, "169.254.169.254"))
      expectBlockedSync(() =>
        (sock.sendMany as Function)(["hi", 53, { toString() { return "169.254.169.254" } }]),
      )
      expectBlockedSync(() =>
        Object.getPrototypeOf(sock).sendMany.call(sock, ["hi", 53, "169.254.169.254"]),
      )
    } finally {
      sock.close()
    }
  })
})
