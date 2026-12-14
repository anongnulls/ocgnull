import { Config } from "effect"

// Every environment variable the CLI reads, in one place. Consumers yield
// these instead of touching process.env so the full surface stays visible,
// typed, and redacted where secret.

// Only for clients connecting to an explicitly selected server.
export const password = Config.Redacted("OCGNULL_PASSWORD").pipe(
  Config.orElse(() => Config.Redacted("OCGNULL_SERVER_PASSWORD")),
  Config.withDefault(undefined),
)

export function session() {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] =>
        entry[1] !== undefined &&
        entry[0] !== "OCGNULL_PASSWORD" &&
        entry[0] !== "OCGNULL_SERVER_PASSWORD" &&
        entry[0] !== "OPENCODE_PASSWORD" &&
        entry[0] !== "OPENCODE_SERVER_PASSWORD",
    ),
  )
}

export * as Env from "./env"
