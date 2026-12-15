import { Config, Effect, Option } from "effect"

const TRUTHY_ENV = /^(?:1|true|yes|on)$/i

export function isAmbientAuthAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.OCGNULL_ALLOW_AMBIENT_AUTH
  return typeof raw === "string" && TRUTHY_ENV.test(raw.trim())
}

export const ambientAuthAllowed = Config.option(Config.String("OCGNULL_ALLOW_AMBIENT_AUTH")).pipe(
  Effect.map((opt) => (Option.isSome(opt) ? TRUTHY_ENV.test(opt.value.trim()) : isAmbientAuthAllowed(process.env))),
)
