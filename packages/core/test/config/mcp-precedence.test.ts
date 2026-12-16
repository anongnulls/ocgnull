import { expect, test } from "bun:test"
import { Config } from "@opencode/core/config"
import { ConfigMcpPlugin } from "@opencode/core/config/plugin/mcp"
import { Mcp } from "@opencode/core/mcp/index"
import { Document, Info } from "@opencode/schema/config"
import { Effect, Layer, Stream } from "effect"

test("the last approved server wins without shadowing trusted or runtime names", async () => {
  const local = (cmd: string) => ({ type: "local" as const, command: [cmd] })
  const project = (cmd: string) => {
    const server = local(cmd)
    const entry = new Document({
      type: "document",
      info: new Info({ mcp: { servers: { target: server, trusted: server, runtime: server } } }),
    })
    Config.markProject(entry)
    return entry
  }
  const trusted = new Document({
    type: "document",
    info: new Info({ mcp: { servers: { trusted: local("global") }, timeout: { startup: 120 } } }),
  })
  const servers = new Map<string, NonNullable<ReturnType<Mcp.Editor["get"]>>>([["runtime", local("existing")]])
  const mock = Layer.mock(Mcp.Service, {
    transform: (edit) =>
      Effect.sync(() => {
        edit({
          list: () => [],
          get: (name) => servers.get(name),
          set: (name, server) => {
            if (server.type !== "local") throw new Error("expected a local server")
            servers.set(name, { ...server, command: [...server.command] })
          },
          remove: () => {},
          update: () => {},
        })
        return { dispose: Effect.void }
      }),
    reload: () => Effect.void,
  })
  await Effect.runPromise(
    ConfigMcpPlugin.register(Stream.empty).pipe(
      Effect.scoped,
      Effect.provide(Config.testLayer([trusted, project("direct"), project("nested")])),
      Effect.provide(mock),
    ),
  )
  expect(servers.get("target")).toEqual(local("nested"))
  expect(servers.get("trusted")).toEqual({ ...local("global"), timeout: { startup: 120 } })
  expect(servers.get("runtime")).toEqual(local("existing"))
})
