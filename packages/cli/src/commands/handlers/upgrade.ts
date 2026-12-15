import { log } from "@clack/prompts"
import { Effect } from "effect"
import { Commands } from "../commands"
import { Runtime } from "../../framework/runtime"
import { handlePromptErrors } from "../../ui/prompt"
import { OPENCODE_VERSION } from "../../version"

export default Runtime.handler(
  Commands.commands.upgrade,
  Effect.fn("cli.upgrade")(function* () {
    log.info(`Current version: ocgnull ${OPENCODE_VERSION}`)
    log.message("To update, fetch the latest source and run `just install` in the checkout.")
  }, handlePromptErrors),
)
