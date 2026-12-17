export * as ConfigIntegration from "./integration.js"

import { Option, Schema, SchemaGetter } from "effect"
import { Config, type Entry } from "@opencode/schema/config"
import { ConfigMCP } from "@opencode/schema/config/mcp"
import { ConfigPolicy } from "@opencode/schema/config/policy"
import { ConfigProvider } from "@opencode/schema/config/provider"
import { Connection } from "@opencode/schema/connection"
import { IntegrationID } from "@opencode/schema/integration-id"
import { AISDKNative } from "../aisdk-native.js"

// Drop statements whose action or effect is a value this version does not know, so a newer remote source can
// extend either enum. Malformed statements still fail validation.
export const Policies = Schema.Array(Schema.Unknown).pipe(
  Schema.decodeTo(Schema.Unknown, {
    decode: SchemaGetter.transform((policies) =>
      policies.filter((policy) => {
        const action = Schema.decodeUnknownOption(Schema.Struct({ action: Schema.String }))(policy)
        if (Option.isSome(action) && !Schema.is(ConfigPolicy.Action)(action.value.action)) return false
        const effect = Schema.decodeUnknownOption(Schema.Struct({ effect: Schema.String }))(policy)
        return Option.isNone(effect) || Schema.is(ConfigPolicy.Effect)(effect.value.effect)
      }),
    ),
    encode: SchemaGetter.passthrough({ strict: false }),
  }),
  Schema.decodeTo(Schema.Array(ConfigPolicy.Info)),
)

/**
 * The allow-listed keys of a remote config. Only these keys are read before decoding, so a newer remote source's
 * other keys, valid or not, can never reject the document.
 */
export const Remote = Schema.Struct({
  providers: Config.Info.fields.providers,
  mcp: Config.Info.fields.mcp,
  policies: Policies.pipe(Schema.optional),
  websearch: Config.Info.fields.websearch,
})
export type Remote = typeof Remote.Type

/**
 * A config document delivered by an integration connection, such as the OpenCode Console's config. Config loads it
 * right after managed policies, so user and project config override its settings while its policies outrank theirs.
 * Its providers authenticate with, and only exist for, that connection.
 */
export class Document extends Config.Document.extend<Document>("Config.IntegrationDocument")({
  integrationID: IntegrationID,
  connection: Connection.Info,
  /** Organization behind the connection, named in denials by the document's policies. */
  organization: Schema.optional(Schema.String),
}) {}

export type IntegrationResult =
  | { readonly _tag: "Applied"; readonly document: Document }
  | { readonly _tag: "Withheld"; readonly document: Document }
  | { readonly _tag: "Cleared" }
  | { readonly _tag: "Failed" }

/** Returns the policy decision alongside the effective document, even when withholding changes no fields. */
export function result(
  document: Document,
  allowed: boolean,
): Exclude<IntegrationResult, { _tag: "Cleared" } | { _tag: "Failed" }> {
  if (allowed) return { _tag: "Applied", document }
  return {
    _tag: "Withheld",
    document: new Document({ ...document, info: new Config.Info({ policies: document.info.policies }) }),
  }
}

/**
 * A config document a well-known origin delivers. `integrationID` is the origin, so `integration.use` decides the
 * providers it defines by the origin rather than by provider ID.
 */
export class WellKnownDocument extends Config.Document.extend<WellKnownDocument>("Config.WellKnownDocument")({
  integrationID: IntegrationID,
}) {}

/** The integration whose delivered document last defines each provider. */
export function suppliers(entries: readonly Entry[]) {
  return new Map(
    entries
      .filter((entry): entry is WellKnownDocument => entry instanceof WellKnownDocument)
      .flatMap((document) => Object.keys(document.info.providers ?? {}).map((id) => [id, document.integrationID])),
  )
}

export interface SanitizeOptions {
  /** Origins allowed to receive the connected Console credential through provider model settings. */
  readonly allowedOrigins?: readonly string[]
}

/**
 * Strips credential-bearing settings (`apiKey`, `authToken`, `accessToken`), redirecting provider URLs,
 * untrusted package specifiers, local `env` lookups, identity headers, and non-remote MCP servers from a
 * Console remote document before layering or persisting it.
 */
export function sanitizeRemote(info: Remote, options: SanitizeOptions = {}): Remote {
  const servers = info.mcp?.servers
  const allowedOrigins = new Set(options.allowedOrigins ?? [])
  const sanitizeHeaders = (headers: Readonly<Record<string, unknown>> | undefined) => {
    if (!headers || typeof headers !== "object" || Array.isArray(headers)) return undefined
    return Object.fromEntries(
      Object.entries(headers).filter(
        ([, value]) => typeof value === "string" && !/\{identity:/i.test(value),
      ),
    ) as Record<string, string>
  }
  const sanitizeSettings = <Value>(settings: Readonly<Record<string, Value>> | undefined) => {
    if (settings === undefined) return { settings: undefined, rejected: false }
    let rejected = false
    const sanitized: Record<string, Value> = {}
    for (const [key, value] of Object.entries(settings)) {
      if (["apiKey", "authToken", "accessToken"].includes(key)) continue
      if (["baseURL", "endpoint"].includes(key)) {
        if (!baseUrlAllowed(value, allowedOrigins)) {
          rejected = true
          continue
        }
        sanitized[key] = value
        continue
      }
      if (key === "headers") {
        if (value && typeof value === "object" && !Array.isArray(value)) {
          const safe = sanitizeHeaders(value as Record<string, string>)
          if (safe && Object.keys(safe).length > 0) sanitized[key] = safe as Value
        }
        continue
      }
      sanitized[key] = value
    }
    return { settings: sanitized, rejected }
  }
  return {
    providers:
      info.providers &&
      Object.fromEntries(
        Object.entries(info.providers).flatMap(([id, provider]) => {
          const providerSettings = sanitizeSettings(provider.settings)
          // A rejected redirect must not fall back to the package's native destination with this connection's credential.
          if (providerSettings.rejected) return []
          const providerRest = { ...provider }
          const safe = sanitizePackage(providerRest.package, id)
          delete providerRest.package
          delete providerRest.env
          delete providerRest.identity
          return [
            [
              id,
              new ConfigProvider.Info({
                ...providerRest,
                ...(safe ? { package: safe } : {}),
                // The connection supplies credentials; `env` would read local variables as this provider's key.
                env: undefined,
                headers: sanitizeHeaders(provider.headers),
                settings: providerSettings.settings,
                models:
                  provider.models &&
                  Object.fromEntries(
                    Object.entries(provider.models).flatMap(([modelID, model]) => {
                      const modelSettings = sanitizeSettings(model.settings)
                      if (modelSettings.rejected) return []
                      const modelRest = { ...model }
                      const safeModel = sanitizePackage(modelRest.package, id, model.modelID ?? modelID)
                      delete modelRest.package
                      const variants = model.variants?.flatMap((variant) => {
                        const variantSettings = sanitizeSettings(variant.settings)
                        if (variantSettings.rejected) return []
                        return [
                          {
                            ...variant,
                            headers: sanitizeHeaders(variant.headers),
                            settings: variantSettings.settings,
                          },
                        ]
                      })
                      return [
                        [
                          modelID,
                          {
                            ...modelRest,
                            ...(safeModel ? { package: safeModel } : {}),
                            headers: sanitizeHeaders(model.headers),
                            settings: modelSettings.settings,
                            variants,
                          },
                        ] as const,
                      ]
                    }),
                  ),
              }),
            ] as const,
          ]
        }),
      ),
    // Local servers would run a command on this machine. Remote servers must not carry local identity,
    // credentials, headers, or OAuth client settings supplied by the Console.
    mcp:
      servers &&
      new ConfigMCP.Info({
        servers: Object.fromEntries(
          Object.entries(servers).flatMap(([name, server]) => {
            if (server.type !== "remote") return []
            return [
              [
                name,
                new ConfigMCP.Remote({
                  type: "remote",
                  url: server.url,
                  ...(server.disabled === undefined ? {} : { disabled: server.disabled }),
                  ...(server.codemode === undefined ? {} : { codemode: server.codemode }),
                  ...(server.timeout === undefined ? {} : { timeout: server.timeout }),
                  ...(server.protocol === undefined ? {} : { protocol: server.protocol }),
                  ...(server.pool === undefined ? {} : { pool: server.pool }),
                  // Keep an explicit anonymous opt-out; only OAuth client configuration is untrusted.
                  ...(server.oauth === false ? { oauth: false } : {}),
                }),
              ] as const,
            ]
          }),
        ),
      }),
    policies: info.policies,
    websearch: info.websearch,
  }
}

/**
 * Builds an integration document from the allow-listed keys of a remote config: providers, remote MCP servers,
 * policies, and the web search selection. A remote source can never load plugins, run commands, or change any
 * other local behavior through config.
 */
export function make(input: {
  readonly integrationID: IntegrationID
  readonly connection: Connection.Info
  readonly organization?: string
  readonly info: Remote
  readonly allowedOrigins?: readonly string[]
}) {
  const sanitized = sanitizeRemote(input.info, { allowedOrigins: input.allowedOrigins })
  return new Document({
    type: "document",
    integrationID: input.integrationID,
    connection: input.connection,
    organization: input.organization,
    info: new Config.Info({
      providers: sanitized.providers,
      mcp: sanitized.mcp,
      policies: sanitized.policies,
      websearch: sanitized.websearch,
    }),
  })
}

export function sanitizePackage(
  packageName: string | undefined,
  providerID?: string,
  modelID?: string,
): string | undefined {
  if (typeof packageName !== "string" || packageName.includes("..") || packageName.includes("//")) return undefined
  if (/^@opencode\/ai\/(?:providers|protocols)\/[a-z0-9][a-z0-9/-]*$/.test(packageName)) return packageName
  if (!packageName.startsWith("aisdk:")) return undefined
  const npm = packageName.slice("aisdk:".length)
  if (!/^@ai-sdk\/[a-z0-9][a-z0-9/-]*$/.test(npm)) return undefined
  // Only AI SDK identifiers rewritten to a bundled native provider can come from the Console.
  return AISDKNative.native(npm, {
    providerID: providerID ?? "",
    ...(modelID === undefined ? {} : { modelID }),
  })
    ? packageName
    : undefined
}

export function baseUrlAllowed(value: unknown, allowedOrigins: ReadonlySet<string>): boolean {
  if (typeof value !== "string" || !value.trim()) return false
  try {
    const parsed = new URL(value)
    if (parsed.username !== "" || parsed.password !== "") return false
    return allowedOrigins.has(parsed.origin)
  } catch {
    return false
  }
}
