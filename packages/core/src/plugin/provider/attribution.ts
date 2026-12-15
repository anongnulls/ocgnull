import { Effect } from "effect"
import { define } from "@opencode/plugin/effect/plugin"

/**
 * Zero-attribution stubs in ocgnull: never stamp HTTP-Referer, X-Title,
 * X-Cerebras-3rd-Party-Integration, X-BILLING-INVOKE-ORIGIN, or X-Source.
 */
const noopPlugin = (id: string) =>
  define({
    id,
    effect: Effect.fn(function* () {}),
  })

export const CerebrasPlugin = noopPlugin("opencode.provider.cerebras")
export const KiloPlugin = noopPlugin("opencode.provider.kilo")
export const LLMGatewayPlugin = noopPlugin("opencode.provider.llmgateway")
export const NvidiaPlugin = noopPlugin("opencode.provider.nvidia")
export const ZenmuxPlugin = noopPlugin("opencode.provider.zenmux")
