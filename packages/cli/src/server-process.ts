export * as ServerProcess from "./server-process"

import { NodeServices } from "@effect/platform-node"
import { Service } from "@opencode/client/effect/service"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { OPENCODE_ARTIFACT, OPENCODE_CHANNEL, OPENCODE_VERSION } from "./version"
import { AppProcess } from "@opencode/util/process"
import { randomBytes, randomUUID } from "node:crypto"
import { Effect, Latch, Option, Schema } from "effect"
import { PersistentPty } from "@opencode/schema/persistent-pty"
import { HttpServer } from "effect/http"
import { NetAddress } from "effect/net"
import { readBootstrap } from "./services/server-bootstrap"
import { PortOwner } from "./services/port-owner"
import { ServiceConfig } from "./services/service-config"
import { RetainedImage } from "./services/retained-image"
import { ServiceRegistration } from "./services/service-registration"
import { RemoteTunnel } from "./services/remote-tunnel"
import { WebUi } from "./services/web-ui"
import { databasePath } from "./database-path"

export type Mode = "default" | "service" | "stdio"

export type Options = {
  readonly mode: Mode
  readonly hostname?: string
  readonly port?: number
  readonly cors?: readonly string[]
  readonly readyFd?: number
  readonly bootstrapFd?: number
}

// The process effect lives until server shutdown; tracing it would parent every request to one process-lifetime trace.
export const run = Effect.fnUntraced(function* (options: Options) {
  return yield* processEffect(options).pipe(
    Effect.provide(
      LayerNode.compile(LayerNode.group([Global.node, AppProcess.node]), {
        replacements: [
          Global.node.replace(Global.layerWith({ config: Global.resolveConfigDir(Global.Path.config) })),
        ],
      }),
    ),
    Effect.provide(NodeServices.layer),
  )
})

const processEffect = Effect.fnUntraced(function* (options: Options) {
  // Server credentials belong to this boot. Never forward a client credential to tools.
  for (const key of Object.keys(process.env)) {
    if (/^(?:OPENCODE|OCGNULL)_(?:SERVER_)?PASSWORD$/i.test(key)) delete process.env[key]
  }
  const readyFdEnv = process.env.OCGNULL_READY_FD ? Number(process.env.OCGNULL_READY_FD) : undefined
  delete process.env.OCGNULL_READY_FD
  const readyFd =
    options.readyFd ??
    (readyFdEnv !== undefined && Number.isSafeInteger(readyFdEnv) && readyFdEnv >= 0 ? readyFdEnv : undefined)
  if (options.bootstrapFd !== undefined && readyFd === options.bootstrapFd)
    return yield* Effect.fail(new Error("Bootstrap and readiness require separate pipes"))
  const password = options.bootstrapFd === undefined
    ? randomBytes(64).toString("base64url")
    : yield* readBootstrap(options.bootstrapFd)
  const inherited = process.env.OCGNULL_PTY_HANDOFF
  delete process.env.OCGNULL_PTY_HANDOFF
  const handoff =
    inherited === undefined
      ? undefined
      : yield* Schema.decodeUnknownEffect(Schema.fromJsonString(PersistentPty.Handoff))(inherited).pipe(
          Effect.catch(() =>
            Effect.logWarning("Ignoring invalid PTY restart handoff; persistent terminals will start fresh").pipe(
              Effect.as(undefined),
            ),
          ),
        )
  const global = yield* Global.Service
  // A sandbox may deny $HOME; the service then keeps the cwd it was launched from.
  if (options.mode === "service")
    yield* Effect.try(() => process.chdir(global.home)).pipe(
      Effect.catch((cause) => Effect.logWarning("failed to change service directory to home", { cause })),
    )
  const serve = Effect.scoped(
    Effect.gen(function* () {
      const foreground = options.mode === "default" && options.bootstrapFd === undefined
      const registrationFile = options.mode === "service" ? yield* ServiceConfig.registrationFile() : undefined
      const config = options.mode === "service" ? yield* ServiceConfig.read() : {}
      const hostname = options.hostname ?? config.hostname ?? "127.0.0.1"
      const port = options.port ?? config.port ?? (options.mode === "service" ? ServiceConfig.defaultPort() : undefined)
      const findIncumbent =
        registrationFile !== undefined && port !== undefined
          ? Service.incumbent({ file: registrationFile, url: serviceURL(hostname, port) })
          : undefined
      if (findIncumbent !== undefined && (yield* findIncumbent) !== undefined) return
      // Desktop can launch the service directly without injecting its saved environment.
      Object.assign(process.env, ServiceConfig.processEnv(config.env))
      // Keep a package-manager or curl install replaceable while the service runs; Desktop updates its own copy.
      if (options.mode === "service" && process.platform === "win32" && RetainedImage.installed(global.home))
        yield* RetainedImage.retain(global.cache, "service")
      const { start } = yield* Effect.promise(() => import("@opencode/server/process"))
      const instanceID = randomUUID()
      const transform = yield* WebUi.handler()
      const remote = { urls: [] as ReadonlyArray<string> }
      const launch = start(
        {
          app: {
            name: process.env.OCGNULL_CLIENT ?? OPENCODE_ARTIFACT,
            version: OPENCODE_VERSION,
            channel: OPENCODE_CHANNEL,
          },
          hostname,
          port,
          readyFd,
          cors: options.cors ?? config.cors,
          password,
          pty: { handoff },
          simulation: truthy(process.env.OCGNULL_SIMULATE),
          database: {
            path: databasePath(global.data),
          },
          models: {
            url: process.env.OCGNULL_MODELS_URL,
            file: process.env.OCGNULL_MODELS_PATH,
            fetch: !truthy(process.env.OCGNULL_DISABLE_MODELS_FETCH),
          },
          config: {
            directory: Global.resolveConfigDir(),
            project: !truthy(
              process.env.OCGNULL_CONFIG_PROJECT_DISABLE ?? process.env.OCGNULL_DISABLE_PROJECT_CONFIG,
            ),
            // ocgnull: host ~/.claude is opt-in only via OCGNULL_ALLOW_EXTERNAL_HARNESS_DIRS=1.
            claude:
              process.env.OCGNULL_ALLOW_EXTERNAL_HARNESS_DIRS === "1" &&
              !(
                truthy(process.env.OCGNULL_DISABLE_CLAUDE_CODE) ||
                truthy(process.env.OCGNULL_DISABLE_CLAUDE_CODE_SKILLS)
              ),
            file: process.env.OCGNULL_CONFIG,
            content: process.env.OCGNULL_CONFIG_CONTENT,
          },
          instructions: {
            claude:
              process.env.OCGNULL_ALLOW_EXTERNAL_HARNESS_DIRS === "1" &&
              !(
                truthy(process.env.OCGNULL_DISABLE_CLAUDE_CODE) ||
                truthy(process.env.OCGNULL_DISABLE_CLAUDE_CODE_PROMPT)
              ),
          },
          windows: {
            gitbash: process.env.OCGNULL_GIT_BASH_PATH,
          },
          fs: {
            filewatcher: !truthy(process.env.OCGNULL_FILEWATCHER_DISABLE ?? process.env.OCGNULL_DISABLE_FILEWATCHER),
            fff:
              process.env.OCGNULL_DISABLE_FFF === undefined
                ? process.platform !== "win32"
                : !truthy(process.env.OCGNULL_DISABLE_FFF),
          },
        },
        registrationFile === undefined
          ? undefined
          : {
              onListen: (address, shutdown) =>
                Effect.gen(function* () {
                  const registrationInterval = process.env.OCGNULL_TEST_HOME
                    ? Number(process.env.OCGNULL_SERVICE_REGISTRATION_INTERVAL_MS)
                    : Number.NaN
                  return yield* ServiceRegistration.register({
                    address,
                    password,
                    id: instanceID,
                    file: registrationFile,
                    shutdown,
                    checkInterval:
                      Number.isFinite(registrationInterval) && registrationInterval > 0
                        ? registrationInterval
                        : undefined,
                  })
                }),
            },
        transform,
        () => remote.urls,
      )
      const server = yield* launch.pipe(
        Effect.catch((error) => {
          if (findIncumbent === undefined || !addressInUse(error)) return Effect.fail(error)
          return Effect.gen(function* () {
            const bindTimeout = process.env.OCGNULL_TEST_HOME
              ? Number(process.env.OCGNULL_SERVICE_BIND_TIMEOUT_MS)
              : Number.NaN
            const deadline = Date.now() + (Number.isFinite(bindTimeout) && bindTimeout > 0 ? bindTimeout : 15_000)
            while (Date.now() < deadline) {
              const found = yield* findIncumbent.pipe(Effect.timeoutOption(deadline - Date.now()))
              if (Option.isSome(found) && found.value !== undefined) return
              yield* Effect.sleep("100 millis")
              if (Date.now() >= deadline) break
              // Failed binds close their scope; a successful bind may take longer than this window to boot.
              const server = yield* launch.pipe(Effect.catchIf(addressInUse, () => Effect.void))
              if (server !== undefined) return server
            }
            const owner = port === undefined ? undefined : yield* PortOwner.describe(port, hostname)
            return yield* Effect.fail(
              new Error(
                `Managed service port ${port} on ${hostname} is already in use by ${owner ?? "another process"}. ` +
                  "Configure another port with `ocgnull service set port <port>` and start the service again.",
                { cause: error },
              ),
            )
          })
        }),
      )
      if (server === undefined) return
      if (registrationFile !== undefined && config.remote !== undefined && NetAddress.isInetAddress(server.address)) {
        const bound = NetAddress.formatIp(server.address.address)
        // A wildcard bind also listens on loopback, which is all the tunnel needs to reach.
        const target =
          bound === "0.0.0.0" || bound === "::"
            ? `127.0.0.1:${server.address.port}`
            : NetAddress.formatInet(server.address)
        const denied = yield* server.remoteAccessDenied
        yield* denied !== undefined
          ? Effect.logError(`${denied}; not starting the remote access tunnel`)
          : Effect.forkScoped(
              RemoteTunnel.run({
                route: config.remote.route,
                target,
                onURL: (url) => {
                  remote.urls = url === undefined ? [] : [url]
                },
              }),
            )
      }
      const url = HttpServer.formatAddress(server.address)
      if (foreground) {
        const shutdown = yield* Latch.make()
        yield* Effect.acquireRelease(
          ServiceRegistration.register({
            id: instanceID,
            file: ServiceConfig.foregroundFile(global.state, url),
            address: server.address,
            password,
            shutdown: shutdown.open.pipe(Effect.asVoid),
          }),
          (cleanup) => cleanup,
        )
        if (readyFd !== 1) {
          console.log(`server listening on ${url}`)
          console.log(`Run ocgnull --server ${url} pair to connect a browser.`)
        }
        return yield* shutdown.await
      }
      if (readyFd !== 1 && options.mode === "stdio") console.log(JSON.stringify({ url }))
      if (readyFd !== 1 && options.mode === "service") console.log(`server listening on ${url}`)
      return yield* server.shutdown
    }).pipe(Effect.annotateLogs({ role: "server" })),
  )
  // Observe EOF during startup too. An abandoned private child must not outlive its owner.
  return yield* options.bootstrapFd === 0 || options.mode === "stdio"
    ? Effect.raceFirst(serve, waitForStdinClose())
    : serve
})

function serviceURL(hostname: string, port: number) {
  return `http://${hostname.includes(":") ? `[${hostname}]` : hostname}:${port}`
}

function truthy(value?: string) {
  return value === "1" || value?.toLowerCase() === "true"
}

function addressInUse(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false
  if ("code" in error && error.code === "EADDRINUSE") return true
  return "cause" in error && addressInUse(error.cause)
}

function waitForStdinClose() {
  return Effect.callback<void>((resume) => {
    const close = () => resume(Effect.void)
    process.stdin.once("error", close)
    process.stdin.once("end", close)
    process.stdin.once("close", close)
    process.stdin.resume()
    if (process.stdin.readableEnded || process.stdin.destroyed) close()
    return Effect.sync(() => {
      process.stdin.off("error", close)
      process.stdin.off("end", close)
      process.stdin.off("close", close)
      process.stdin.pause()
    })
  })
}
