import { describe, expect } from "bun:test"
import { Effect } from "effect"
import { TestClock } from "effect/testing"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { Credential } from "@opencode/core/credential"
import { Integration } from "@opencode/core/integration"
import { Model } from "@opencode/core/model"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { OpencodePlugin } from "@opencode/core/plugin/provider/opencode"
import { Provider } from "@opencode/core/provider"
import { withEnv } from "../fixture/env"
import { drain } from "../lib/clock"
import { testEffect } from "../lib/effect"
import { PluginTestLayer } from "./fixture"

const it = testEffect(PluginTestLayer)

const addPlugin = Effect.fn(function* () {
  const plugin = yield* Plugin.Service
  const host = yield* PluginHost.make(plugin, "test")
  yield* OpencodePlugin.effect(host)
})

const inProcess = (handler: (request: Request) => Response | Promise<Response>) =>
  Effect.provideService(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      HttpClientRequest.toWeb(request).pipe(
        Effect.orDie,
        Effect.flatMap((web) => Effect.promise(async () => handler(web))),
        Effect.map((response) => HttpClientResponse.fromWeb(request, response)),
      ),
    ),
  )

describe("OpencodePlugin (ocgnull invariants)", () => {
  it.effect("registers device OAuth and API key methods with zero unauthenticated free-tier activation", () =>
    Effect.gen(function* () {
      const requests: string[] = []
      yield* addPlugin().pipe(
        inProcess((req) => {
          requests.push(new URL(req.url).pathname)
          return new Response(null, { status: 500 })
        }),
      )
      const integrations = yield* Integration.Service
      const opencode = yield* integrations.get(Integration.ID.make("opencode"))
      expect(opencode?.name).toBe("OpenCode")
      expect(opencode?.methods).toEqual([
        {
          id: Integration.MethodID.make("device"),
          type: "oauth",
          label: "OpenCode account",
          form: [
            {
              key: "server",
              type: "string",
              format: "uri",
              hidden: true,
              default: "https://opencode.ai/console",
            },
          ],
        },
        {
          type: "key",
          label: "API key (service account)",
        },
      ])
      const providers = yield* Provider.Service
      const provider = yield* providers.get(Provider.ID.opencode)
      expect(provider?.settings?.apiKey).not.toBe("public")
      expect(provider?.activation).not.toBe("enabled")
      expect(requests).toEqual([])
    }),
  )

  it.effect("honors OCGNULL_OPENCODE_OAUTH_CLIENT_ID override during device login and loads Go subscription config", () =>
    Effect.gen(function* () {
      const seenClientIds: string[] = []
      const seenPaths: string[] = []
      const handler = async (req: Request) => {
        const url = new URL(req.url)
        seenPaths.push(url.pathname)
        if (url.pathname === "/auth/device/code") {
          const body = (await req.json()) as { client_id: string }
          seenClientIds.push(body.client_id)
          return Response.json({
            device_code: "dev_123",
            user_code: "ABCD-1234",
            verification_uri_complete: "/device?user_code=ABCD-1234",
            expires_in: 300,
            interval: 0,
          })
        }
        if (url.pathname === "/auth/device/token") {
          const body = (await req.json()) as { client_id: string }
          seenClientIds.push(body.client_id)
          return Response.json({
            access_token: "access_tok",
            refresh_token: "refresh_tok",
            expires_in: 3600,
            org_id: "wrk_go",
          })
        }
        if (url.pathname === "/api/user") {
          return Response.json({ id: "usr_1", email: "user@example.com" })
        }
        if (url.pathname === "/api/orgs") {
          return Response.json([{ id: "wrk_go", name: "Personal" }])
        }
        if (url.pathname === "/api/v2/config") {
          return Response.json(
            {
              providers: {
                "opencode-go": {
                  name: "OpenCode Go",
                  package: "@opencode/ai/providers/openai-compatible",
                  settings: { baseURL: "https://opencode.ai/inference/go/openai/v1" },
                  models: {
                    "glm-5-go": { name: "GLM-5" },
                  },
                },
              },
            },
            { headers: { "x-opencode-instructions-skills": "1" } },
          )
        }
        return new Response(null, { status: 404 })
      }

      yield* withEnv(
        {
          OCGNULL_OPENCODE_OAUTH_CLIENT_ID: "custom-opencode-client",
          OCGNULL_ALLOW_BACKGROUND_PROVIDER_REFRESH: undefined,
          OCGNULL_ALLOW_REMOTE_CONFIG_URLS: undefined,
        },
        () =>
          Effect.gen(function* () {
            yield* addPlugin().pipe(inProcess(handler))
            const integrations = yield* Integration.Service
            const attempt = yield* integrations.oauth
              .connect({
                integrationID: Integration.ID.make("opencode"),
                methodID: Integration.MethodID.make("device"),
                answer: { server: "http://127.0.0.1:19999" },
              })
              .pipe(inProcess(handler))
            expect(attempt.url).toBe("http://127.0.0.1:19999/device?user_code=ABCD-1234")
            yield* drain

            const models = yield* Model.Service
            const available = yield* models.available()
            expect(available.some((m) => m.providerID === "opencode-go" && m.id === "glm-5-go")).toBe(true)
            expect(seenClientIds).toEqual(["custom-opencode-client", "custom-opencode-client"])
            // Remote instructions & skills must NOT be fetched when OCGNULL_ALLOW_REMOTE_CONFIG_URLS is unset.
            expect(seenPaths).not.toContain("/api/v2/instructions")
            expect(seenPaths).not.toContain("/api/v2/skills")

            // Advancing the clock by 15 minutes must NOT trigger background polling by default.
            const countAfterLogin = seenPaths.length
            yield* TestClock.adjust("15 minutes")
            yield* drain
            expect(seenPaths.length).toBe(countAfterLogin)
          }),
      )
    }),
  )

  it.effect("gates periodic background config polling on OCGNULL_ALLOW_BACKGROUND_PROVIDER_REFRESH=1", () =>
    Effect.gen(function* () {
      let configFetches = 0
      const handler = async (req: Request) => {
        const path = new URL(req.url).pathname
        if (path === "/api/v2/config") {
          configFetches++
          return Response.json({ providers: {} })
        }
        return new Response(null, { status: 404 })
      }

      const credentials = yield* Credential.Service
      yield* credentials.create({
        integrationID: Integration.ID.make("opencode"),
        value: Credential.OAuth.make({
          type: "oauth",
          methodID: Integration.MethodID.make("device"),
          access: "tok",
          refresh: "ref",
          expires: Date.now() + 3600_000,
          metadata: { server: "http://127.0.0.1:19999", orgID: "wrk_1", orgName: "Personal" },
        }),
      })

      yield* withEnv({ OCGNULL_ALLOW_BACKGROUND_PROVIDER_REFRESH: "1" }, () =>
        Effect.gen(function* () {
          yield* addPlugin().pipe(inProcess(handler))
          expect(configFetches).toBe(1)
          yield* TestClock.adjust("7 minutes")
          yield* drain
          expect(configFetches).toBeGreaterThanOrEqual(2)
        }),
      )
    }),
  )
})
