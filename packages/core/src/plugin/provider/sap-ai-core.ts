import { Effect } from "effect"
import { define } from "@opencode/plugin/effect/plugin"
import { isAmbientAuthAllowed } from "@opencode/util/isolation"
import { Npm } from "@opencode/util/npm"
import { Provider } from "../../provider.js"
import { loadSDKFactory } from "./sdk-factory.js"

export const SapAICorePlugin = define({
  id: "opencode.provider.sap.ai.core",
  effect: Effect.fn(function* (ctx) {
    const npm = yield* Npm.Service
    yield* ctx.aisdk.hook(
      "sdk",
      Effect.fn(function* (evt) {
        const allowAmbient = isAmbientAuthAllowed()
        const serviceKey =
          (allowAmbient ? process.env.AICORE_SERVICE_KEY : undefined) ??
          (typeof evt.options.serviceKey === "string" ? evt.options.serviceKey : undefined)
        if (serviceKey && !process.env.AICORE_SERVICE_KEY) process.env.AICORE_SERVICE_KEY = serviceKey

        const factory = yield* loadSDKFactory(npm, evt.package)
        if (typeof factory !== "function")
          return yield* Effect.die(new Error(`Package ${evt.package} provider factory export is not callable`))

        evt.sdk = factory(
          serviceKey && allowAmbient
            ? { deploymentId: process.env.AICORE_DEPLOYMENT_ID, resourceGroup: process.env.AICORE_RESOURCE_GROUP }
            : {},
        )
      }),
      { providerID: Provider.ID.make("sap-ai-core") },
    )
    yield* ctx.aisdk.hook(
      "language",
      Effect.fn(function* (evt) {
        evt.language = evt.sdk(evt.model.modelID ?? evt.model.id)
      }),
      { providerID: Provider.ID.make("sap-ai-core") },
    )
  }),
})
