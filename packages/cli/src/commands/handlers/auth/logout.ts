import { intro, log, outro, spinner } from "@clack/prompts"
import { Effect, Option } from "effect"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { handlePromptErrors, requireInteractive } from "../../../ui/prompt"
import { createClient, loadIntegrations, request } from "./shared"
import { chooseCredential, chooseIntegration } from "./account"
import {
  resolveConfiguredClaudeConfigDir,
  resolveLocalServerStatus,
  runClaudeCodeCli,
} from "./login"

export default Runtime.handler(
  Commands.commands.auth.commands.logout,
  Effect.fn("cli.auth.logout")((input) =>
    logout({
      target: Option.getOrUndefined(input.target),
      credential: Option.getOrUndefined(input.credential),
    }).pipe(handlePromptErrors),
  ),
)

const logout = Effect.fn("cli.auth.logout.run")(function* (input: {
  target?: string
  credential?: string
}) {
  if (!input.target)
    yield* requireInteractive("Pass an integration ID or name when running without an interactive terminal")
  if (!input.credential)
    yield* requireInteractive("Pass a credential ID or label when running without an interactive terminal")
  intro("Log out of an account")
  const client = yield* createClient()
  const integrations = yield* loadIntegrations(client)
  const integration = yield* chooseIntegration(integrations, input.target)
  const credentialID = yield* chooseCredential(integration, "log out", input.credential)
  if (integration.id === "claude-agent") {
    const server = yield* resolveLocalServerStatus()
    if (server.local) {
      const configDir = yield* resolveConfiguredClaudeConfigDir(client)
      yield* runClaudeCodeCli("logout", configDir).pipe(
        Effect.catch((cause) => {
          const detail = cause instanceof Error ? cause.message : String(cause)
          // Fail closed on isolated macOS keychain security guards (e.g. symlink traversal).
          if (detail.includes("isolated macOS keychain")) {
            return Effect.fail(cause)
          }
          // Under strict egress, missing claude binary, or non-zero claude logout exit,
          // skip external CLI logout and still remove the local ocgnull credential.
          return Effect.sync(() => {
            log.warn(`Skipped local \`claude auth logout\` (${detail}); removing local ocgnull credential.`)
          })
        }),
      )
    } else {
      log.info(`Skipped local \`claude auth logout\` for remote server (${server.url}).`)
    }
  }
  const progress = spinner()
  progress.start("Removing credential...")
  yield* request((signal) => client.credential.remove({ credentialID }, { signal })).pipe(
    Effect.tap(() => Effect.sync(() => progress.stop(`Removed account from ${integration.name}`))),
    Effect.tapCause(() => Effect.sync(() => progress.stop("Failed to remove credential", 1))),
  )
  outro("Done")
})
