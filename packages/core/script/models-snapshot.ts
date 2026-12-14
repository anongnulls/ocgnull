import { gzipSync } from "node:zlib"
import type { BunPlugin } from "bun"
import { Effect } from "effect"
import { ModelsDev } from "../src/models-dev"

// A floor, not equality: guards against an error page or a truncated body
// that still parses as a small object.
const MINIMUM_PROVIDERS = 100
export const committedSnapshot = new URL("../src/models-dev/snapshot.txt", import.meta.url)

export async function fetchModelsSnapshot() {
  throw new Error("Remote model catalog fetching is permanently disabled in ocgnull. Use the committed offline snapshot.")
}

async function compile(text: string) {
  const { snapshots, dateCosts } = await Effect.runPromise(ModelsDev.decodeSnapshotForCompile(text))
  const compiled: ModelsDev.CompiledSnapshot = {
    base: gzipSync(JSON.stringify(snapshots), { level: 9 }).toString("base64"),
    dateCosts,
  }
  return { compiled, providers: snapshots.length }
}

export async function compileModelsSnapshot(text: string): Promise<ModelsDev.CompiledSnapshot> {
  return (await compile(text)).compiled
}

export function compiledModelsSnapshotModule(compiled: ModelsDev.CompiledSnapshot) {
  return `export const bundled = ${JSON.stringify(compiled)}\n`
}

export async function bundledModelsSnapshot() {
  const file = process.env.OCGNULL_MODELS_SNAPSHOT
  const { compiled, providers } = await compile(await Bun.file(file ?? committedSnapshot).text())
  if (file) {
    if (providers < MINIMUM_PROVIDERS)
      throw new Error(`models.dev catalog has ${providers} providers, expected at least ${MINIMUM_PROVIDERS}`)
    console.log(`bundling models.dev catalog from ${file} (${providers} providers)`)
  }
  return compiled
}

export function modelsSnapshotPlugin(compiled: ModelsDev.CompiledSnapshot): BunPlugin {
  const contents = compiledModelsSnapshotModule(compiled)
  return {
    name: "opencode-models-snapshot",
    setup(build) {
      build.onLoad({ filter: /models-dev[/\\]bundled\.[jt]s$/ }, () => ({ contents, loader: "js" }))
    },
  }
}
