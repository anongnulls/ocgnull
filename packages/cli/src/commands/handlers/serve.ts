import { Effect, Option } from "effect"
import { Commands } from "../commands"
import { Runtime } from "../../framework/runtime"
import { ServerProcess } from "../../server-process"

export default Runtime.handler(
  Commands.commands.serve,
  Effect.fnUntraced(function* (input) {
    if (input.service && input.stdio) return yield* Effect.fail(new Error("--service and --stdio cannot be combined"))
    if (input.service && Option.isSome(input.bootstrapFd))
      return yield* Effect.fail(new Error("--bootstrap-fd is only supported by private servers"))
    if (input.stdio && Option.isNone(input.bootstrapFd))
      return yield* Effect.fail(new Error("--stdio requires --bootstrap-fd"))
    return yield* ServerProcess.run({
      mode: input.service ? "service" : input.stdio ? "stdio" : "default",
      hostname: Option.getOrUndefined(input.hostname),
      port: Option.getOrUndefined(input.port),
      cors: input.cors.length > 0 ? input.cors : undefined,
      readyFd: Option.getOrUndefined(input.readyFd),
      bootstrapFd: Option.getOrUndefined(input.bootstrapFd),
    })
  }),
)
