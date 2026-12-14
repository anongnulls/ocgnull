import { readFile } from "node:fs/promises"
import path from "path"
import { Context, Effect, Layer } from "effect"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { install, sha256 } from "../util/private-executable.js"
import { which } from "../util/which.js"
import bundled from "./bundled.js"
import { VERSION } from "./release.js"

export namespace RipgrepBinary {
  interface Interface {
    readonly filepath: Effect.Effect<string, Error>
    /** The rg `filepath` finds without downloading one, if any. */
    readonly installed: Effect.Effect<string | undefined>
  }

  export class Service extends Context.Service<Service, Interface>()("@opencode/RipgrepBinary") {}

  const toError = (cause: unknown) => (cause instanceof Error ? cause : new Error(String(cause)))

  const layer = Layer.effect(
    Service,
    Effect.gen(function* () {
      const fs = yield* FSUtil.Service
      const global = yield* Global.Service

      const executable = process.platform === "win32" ? "rg.exe" : "rg"
      const root = path.join(global.bin, "ripgrep")
      // Downloads go in one folder per pinned version, so a new pin replaces the copy an older OpenCode installed. The
      // archive is checked against the pinned hash; the extracted copy isn't checked again on reuse.
      const target = path.join(root, VERSION, executable)
      const existing = Effect.gen(function* () {
        const override = process.env.OCGNULL_RIPGREP_PATH
        if (override && (yield* fs.isFile(override).pipe(Effect.orDie))) return override
        const system = yield* Effect.sync(() => which(executable))
        if (system && (yield* fs.isFile(system).pipe(Effect.orDie))) return system
        if (bundled) return
        if (yield* fs.isFile(target).pipe(Effect.orDie)) return target
      })
      // Like opencode-pty: `<root>/<version>-<sha16>/rg`, checked against the embedded hash, reinstalled if it differs.
      const installBundled = (asset: NonNullable<typeof bundled>) =>
        Effect.tryPromise({
          try: () =>
            install({
              root,
              name: "rg",
              version: VERSION,
              sha256: asset.sha256,
              read: async () => new Uint8Array(await readFile(asset.path)),
              replaceInvalid: true,
            }),
          catch: toError,
        })

      const filepath = yield* Effect.cached(
        Effect.gen(function* () {
          const found = yield* existing
          if (found) return found
          if (bundled) return yield* installBundled(bundled)
          throw new Error("Install ripgrep or set OCGNULL_RIPGREP_PATH to a local executable.")
        }),
      )

      return Service.of({
        filepath,
        // With a bundled copy `filepath` never downloads; without one, only what is already there is used.
        // Any failure, defects included, reads as no copy.
        installed: Effect.gen(function* () {
          return bundled ? yield* filepath : yield* existing
        }).pipe(
          Effect.orElseSucceed(() => undefined),
          Effect.catchDefect(() => Effect.succeed(undefined)),
        ),
      })
    }),
  )

  export function verify(bytes: Uint8Array, filename: string, expected: string) {
    const actual = sha256(bytes)
    if (actual !== expected)
      throw new Error(`ripgrep download ${filename} failed SHA-256 verification: expected ${expected}, got ${actual}`)
  }

  export const node = makeGlobalNode({
    service: Service,
    layer: layer,
    deps: [FSUtil.node, Global.node],
  })
}
