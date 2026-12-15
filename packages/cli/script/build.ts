#!/usr/bin/env bun

import { $ } from "bun"
import { createHash } from "node:crypto"
import { copyFile, cp, mkdir, readdir, rm } from "fs/promises"
import { createRequire } from "node:module"
import path from "path"
import { Script } from "@opencode/script"
import { embed } from "@opencode/script/highlights"
import { createSolidTransformPlugin } from "@opentui/solid/bun-plugin"
import type { BunPlugin } from "bun"
import pkg from "../package.json"
import { discoverPluginRuntimeSpecifiers, pluginRuntimeLoaderCode } from "@opencode/plugin/runtime-modules"
import { buildAppArchive } from "./app-assets"
import { verifyArtifact } from "./verify-artifact"
import { resolveOpencodePty } from "./opencode-pty"
import { resolveRipgrep } from "./ripgrep"
import { NativeArch } from "../../../script/native-arch"
import { bundledModelsSnapshot, modelsSnapshotPlugin } from "../../core/script/models-snapshot"

const dir = path.resolve(import.meta.dirname, "..")
const binary = "ocgnull"
const outdir = path.resolve(
  dir,
  process.argv.find((arg) => arg.startsWith("--outdir="))?.slice("--outdir=".length) ?? "dist",
)
if (outdir === dir) throw new Error("--outdir must not be the package directory")
process.chdir(dir)

await rm(outdir, { recursive: true, force: true })

const singleFlag = process.argv.includes("--single")
const baselineFlag = process.argv.includes("--baseline")
const requestedTarget = process.env.OPENCODE_TARGET
const skipInstall = process.argv.includes("--skip-install")
const skipWebUi = process.argv.includes("--skip-web-ui")
// For builds without network access that put their own rg on PATH, such as Nix.
const skipRipgrep = process.argv.includes("--skip-ripgrep")
const solidPlugin = createSolidTransformPlugin()
const highlights = Script.preview ? undefined : embed(process.env.OPENCODE_RELEASE_NOTES)
const releaseAssets = new Map<string, Promise<Map<string, string>>>()
const modelsSnapshot = modelsSnapshotPlugin(await bundledModelsSnapshot())

const allTargets: {
  os: string
  arch: "arm64" | "x64"
  abi?: "musl"
  avx2?: false
}[] = [
  { os: "linux", arch: "arm64" },
  { os: "linux", arch: "x64" },
  { os: "linux", arch: "x64", avx2: false },
  { os: "linux", arch: "arm64", abi: "musl" },
  { os: "linux", arch: "x64", abi: "musl" },
  { os: "linux", arch: "x64", abi: "musl", avx2: false },
  { os: "darwin", arch: "arm64" },
  { os: "darwin", arch: "x64" },
  { os: "darwin", arch: "x64", avx2: false },
  { os: "win32", arch: "arm64" },
  { os: "win32", arch: "x64" },
  { os: "win32", arch: "x64", avx2: false },
]

const targets =
  requestedTarget !== undefined
    ? allTargets.filter((item) => targetName(item) === `${binary}-${requestedTarget}`)
    : singleFlag
      ? allTargets.filter((item) => {
          if (item.os !== process.platform || item.arch !== process.arch) return false
          if (item.avx2 === false) return baselineFlag
          return item.abi === undefined
        })
      : allTargets
if (!targets.length) throw new Error(`Unknown build target: ${requestedTarget}`)

// Bun 1.4.4 skips native packages for the other libc by default, but the musl targets need them.
if (!skipInstall)
  await $`bun install --os="*" --cpu="*" --libc="*" @opentui/core@${pkg.dependencies["@opentui/core"]} @opencode/pty@${pkg.dependencies["@opencode/pty"]}`
const appArchive = path.join(dir, ".cache", "bun-app-archive.bin")
await Bun.write(appArchive, await buildAppArchive(Script.channel, Script.version, { skipBuild: skipWebUi }))
const appAssetsPlugin: BunPlugin = {
  name: "opencode-app-assets",
  setup(build) {
    build.onResolve({ filter: /^virtual:opencode-app-assets$/ }, () => ({
      path: "opencode-app-assets",
      namespace: "opencode",
    }))
    build.onLoad({ filter: /^opencode-app-assets$/, namespace: "opencode" }, () => ({
      loader: "js",
      // Embedded as a file, not a string: its bytes go into the executable once and unencoded.
      contents: `import { readFileSync } from "node:fs"
import archive from ${JSON.stringify(appArchive.replaceAll("\\", "/"))} with { type: "file" }
export default () => readFileSync(archive)`,
    }))
  },
}
const pluginRuntimeEntries = discoverPluginRuntimeSpecifiers()
const pluginRuntimeModulesSource = [
  "export const resolveHostPackageRoots = () => []",
  "const modules = {",
  ...[...pluginRuntimeEntries.keys()].map(
    (specifier) => `  ${JSON.stringify(specifier)}: ${pluginRuntimeLoaderCode(specifier, pluginRuntimeEntries)},`,
  ),
  "}",
  "export const loadRuntimeModules = () => modules",
].join("\n")
const pluginRuntimePlugin: BunPlugin = {
  name: "opencode-plugin-runtime",
  setup(build) {
    build.onLoad({ filter: /plugin[/\\]src[/\\]runtime-modules\.ts$/ }, () => ({
      contents: pluginRuntimeModulesSource,
      loader: "ts",
    }))
    // Keep attribution for embedded syntax queries as repository-relative source paths.
    // These are static comments. The grammar and the query bodies are unchanged.
    build.onLoad({ filter: /[/\\]@opentui[/\\]core[/\\]assets[/\\].+\.scm$/ }, async ({ path }) => ({
      contents: (await Bun.file(path).text()).replace(/^(; Query from: )https?:\/\/[^/]+\//gm, "$1"),
      loader: "file",
    }))
    // Keep both documentation routes local. The upstream CDN variant must use
    // the same inline renderer, even if a caller explicitly selects that layer.
    build.onLoad({ filter: /[/\\]effect[/\\]dist[/\\]http-api[/\\]HttpApiScalar\.js$/ }, async ({ path }) => {
      const source = await Bun.file(path).text()
      const inline = source.replace(
        /const scalarScript = options\.source\._tag === "Cdn" \?.+ : (`<script>\$\{options\.source\.source\}<\/script>`);/,
        "const scalarScript = $1;",
      )
      const contents = inline.replace(
        /export const layerCdn = \(api, options\) => HttpRouter\.use\([\s\S]*?^\}\)\);/m,
        "export const layerCdn = layer;",
      )
      if (source === inline || contents === inline) throw new Error("Review the Effect API documentation renderer")
      return { contents, loader: "js" }
    })
    build.onLoad({ filter: /[/\\]internal[/\\]httpApi(?:Scalar|Swagger)\.js$/ }, () => ({
      contents: `export const css = ""; export const javascript = ${JSON.stringify(`
        function renderSpec(target, spec) {
          const pre = document.createElement("pre")
          pre.textContent = JSON.stringify(spec, null, 2)
          target.replaceChildren(pre)
        }
        window.Scalar = { createApiReference: (target, options) => renderSpec(target, options.content) }
        window.SwaggerUIBundle = options => renderSpec(document.querySelector(options.dom_id), options.spec)
      `)}`,
      loader: "js",
    }))
  },
}
// Bun drops `export * from "ws"` in this sideEffects-free module, leaving NodeWS.WebSocketServer undefined and
// failing every WebSocket upgrade in the compiled binary. Bun's built-in ws has no PerMessageDeflate.
const wsReexportPlugin: BunPlugin = {
  name: "ws-named-reexports",
  setup(build) {
    build.onLoad({ filter: /platform-node-shared[/\\]dist[/\\]NodeWS\.js$/ }, () => ({
      contents:
        'export { createWebSocketStream, extension, Receiver, Sender, subprotocol, WebSocket, WebSocketServer } from "ws"',
      loader: "js",
    }))
  },
}

for (const item of targets) {
  const opencodePty = await resolveOpencodePty({
    platform: item.os,
    arch: item.arch,
    ...(item.os === "linux" ? { libc: item.abi ?? "glibc" } : {}),
  })
  const opencodePtyPlugin: BunPlugin = {
    name: "opencode-pty-binary",
    setup(build) {
      build.onLoad({ filter: /persistent-pty[/\\]pty-binding\.ts$/ }, () => ({
        loader: "js",
        contents: opencodePty
          ? `import file from ${JSON.stringify(opencodePty.source)} with { type: "file" }
export default { path: file, version: ${JSON.stringify(opencodePty.version)}, sha256: ${JSON.stringify(opencodePty.sha256)} }`
          : "export default undefined",
      }))
    },
  }
  const ripgrep = skipRipgrep ? undefined : await resolveRipgrep(item)
  const ripgrepPlugin: BunPlugin = {
    name: "ripgrep-binary",
    setup(build) {
      build.onLoad({ filter: /ripgrep[/\\]bundled\.ts$/ }, () => ({
        loader: "js",
        contents: ripgrep
          ? `import file from ${JSON.stringify(ripgrep.path.replaceAll("\\", "/"))} with { type: "file" }
export default { path: file, sha256: ${JSON.stringify(ripgrep.sha256)} }`
          : "export default undefined",
      }))
    },
  }
  const parcelWatcherPackage = `@parcel/watcher-${item.os}-${item.arch}${item.os === "linux" ? `-${item.abi ?? "glibc"}` : ""}`
  const parcelWatcherPlugin: BunPlugin = {
    name: "parcel-watcher-binding",
    setup(build) {
      build.onLoad({ filter: /filesystem[/\\]watcher-binding\.ts$/ }, () => ({
        contents: `export default () => require(${JSON.stringify(parcelWatcherPackage)})`,
        loader: "js",
      }))
    },
  }
  const irohBindingPlugin: BunPlugin = {
    name: "iroh-binding",
    setup(build) {
      build.onLoad({ filter: /machine[/\\]iroh-binding\.ts$/ }, () => ({
        contents: `export default async () => undefined`,
        loader: "js",
      }))
    },
  }
  const target = targetName(item)
  const name = target.replace(binary, "cli")
  const executablePath = await compileExecutable(item)
  console.log(`building ${name}`)
  const result = await Bun.build({
    entrypoints: ["./src/index.ts", "./src/photon-worker.ts", "./src/claude-folder-worker.ts"],
    tsconfig: "./tsconfig.json",
    plugins: [
      appAssetsPlugin,
      solidPlugin,
      parcelWatcherPlugin,
      irohBindingPlugin,
      opencodePtyPlugin,
      ripgrepPlugin,
      pluginRuntimePlugin,
      wsReexportPlugin,
      modelsSnapshot,
    ],
    external: ["node-gyp", "@anthropic-ai/claude-agent-sdk"],
    format: "esm",
    minify: true,
    bytecode: true,
    sourcemap: "none",
    splitting: true,
    compile: {
      autoloadBunfig: false,
      autoloadDotenv: false,
      autoloadTsconfig: true,
      autoloadPackageJson: true,
      target: target.replace(binary, "bun") as Bun.Build.CompileTarget,
      ...(executablePath ? { executablePath } : {}),
      outfile: path.join(outdir, name, "bin", binary),
      execArgv: [
        "--smol",
        "--user-agent=client",
        "--use-system-ca",
        "--no-warnings",
        "--",
      ],
      windows: {},
    },
    define: {
      OPENCODE_VERSION: `'${Script.version}'`,
      OPENCODE_CLI_NAME: "'ocgnull'",
      OPENCODE_CHANNEL: `'${Script.channel}'`,
      OPENCODE_ARTIFACT: `'cli'`,
      ...(highlights ? { OPENCODE_RELEASE_HIGHLIGHTS: JSON.stringify(highlights) } : {}),
      OPENCODE_LIBC: item.os === "linux" ? `'${item.abi ?? "glibc"}'` : "undefined",
      // FFF_LIBC selects the fff native lib variant: "musl" or "gnu".
      FFF_LIBC: item.os === "linux" ? `'${item.abi ?? "gnu"}'` : "undefined",
      ...(item.os === "linux" ? { "process.env.OPENTUI_LIBC": JSON.stringify(item.abi ?? "glibc") } : {}),
    },
  })

  if (!result.success) {
    for (const log of result.logs) console.error(log)
    process.exit(1)
  }
  await NativeArch.verify(path.join(outdir, name, "bin", item.os === "win32" ? `${binary}.exe` : binary), item.arch)

  await Bun.write(
    path.join(outdir, name, "package.json"),
    JSON.stringify(
      {
        name: `@opencode/${name}`,
        version: Script.version,
        private: true,
        license: "MIT AND LGPL-2.1-or-later",
        repository: { type: "git", url: "git+https://github.com/tenignull/ocgnull.git" },
        os: [item.os],
        cpu: [item.arch],
      },
      null,
      2,
    ),
  )
  await copyDistNotices(item, path.join(outdir, name))
  await copyExternalClaudeAgentSdk(path.join(outdir, name))
  await verifyArtifact(path.join(outdir, name))
}

async function copyExternalClaudeAgentSdk(targetDir: string) {
  const repoRoot = path.resolve(dir, "../..")
  const candidates: string[] = []
  try {
    const req = createRequire(path.join(repoRoot, "packages", "core", "package.json"))
    candidates.push(path.dirname(req.resolve("@anthropic-ai/claude-agent-sdk/package.json")))
  } catch {
    // Fall back to known workspace paths below.
  }
  candidates.push(
    path.join(repoRoot, "packages", "core", "node_modules", "@anthropic-ai", "claude-agent-sdk"),
    path.join(repoRoot, "node_modules", "@anthropic-ai", "claude-agent-sdk"),
    path.join(repoRoot, "node_modules", ".bun", "node_modules", "@anthropic-ai", "claude-agent-sdk"),
  )

  let srcDir: string | undefined
  for (const candidate of candidates) {
    if (await Bun.file(path.join(candidate, "package.json")).exists()) {
      srcDir = candidate
      break
    }
  }
  if (!srcDir) {
    throw new Error("Missing locally installed @anthropic-ai/claude-agent-sdk package; run 'just install' first.")
  }

  const destDir = path.join(targetDir, "node_modules", "@anthropic-ai", "claude-agent-sdk")
  await mkdir(path.dirname(destDir), { recursive: true })
  await cp(srcDir, destDir, {
    recursive: true,
    dereference: true,
    filter: (source) => {
      const rel = path.relative(srcDir, source)
      if (!rel) return true
      const segments = rel.split(path.sep)
      // Exclude nested node_modules and any optional platform binary sub-packages.
      if (segments.includes("node_modules")) return false
      if (segments.some((seg) => seg.startsWith("claude-agent-sdk-"))) return false
      return true
    },
  })
}

async function copyDistNotices(item: (typeof allTargets)[number], targetDir: string) {
  const repoRoot = path.resolve(dir, "../..")
  for (const file of ["LICENSE", "NOTICE", "THIRD_PARTY_LICENSES.txt"]) {
    await copyFile(path.join(repoRoot, file), path.join(targetDir, file))
  }

  const licensesDir = path.join(targetDir, "licenses")
  await mkdir(licensesDir, { recursive: true })
  for (const file of ["LICENSE", "NOTICE", "THIRD_PARTY_LICENSES.txt"]) {
    await copyFile(path.join(repoRoot, file), path.join(licensesDir, file))
  }
  const extraNotices: readonly [string, string][] = [
    ["packages/app/src/assets/fonts/OpenMono-OFL.txt", "OpenMono-OFL.txt"],
    ["packages/ui/src/assets/fonts/Inter-OFL.txt", "Inter-OFL.txt"],
    ["packages/ui/src/assets/fonts/JetBrainsMono-OFL.txt", "JetBrainsMono-OFL.txt"],
    ["packages/app/src/settings/about/notices/nerd-fonts-notice.txt", "nerd-fonts-notice.txt"],
    ["packages/app/src/settings/about/notices/betteroffice-notice.txt", "betteroffice-notice.txt"],
    ["packages/app/src/settings/about/notices/apache-2.0.txt", "apache-2.0.txt"],
  ]
  for (const [srcRel, destName] of extraNotices) {
    await copyFile(path.join(repoRoot, srcRel), path.join(licensesDir, destName))
  }

  const platformPkg = `core-${item.os}-${item.arch}${item.os === "linux" && item.abi === "musl" ? "-musl" : ""}`
  const candidates: string[] = []
  try {
    const req = createRequire(import.meta.url)
    candidates.push(path.dirname(req.resolve(`@opentui/${platformPkg}/package.json`)))
  } catch {
    // Fallback to known workspace and Bun linker paths.
  }
  candidates.push(
    path.join(repoRoot, "node_modules", "@opentui", platformPkg),
    path.join(repoRoot, "node_modules", ".bun", "node_modules", "@opentui", platformPkg),
    path.join(dir, "node_modules", "@opentui", platformPkg),
  )

  let openTuiDir: string | undefined
  for (const candidate of candidates) {
    if (await Bun.file(path.join(candidate, "LICENSE-FFMPEG")).exists()) {
      openTuiDir = candidate
      break
    }
  }
  if (!openTuiDir) {
    throw new Error(`Missing @opentui/${platformPkg} notice files (expected LICENSE-FFMPEG and FFMPEG-SOURCE.md)`)
  }

  const openTuiPkg = JSON.parse(await Bun.file(path.join(openTuiDir, "package.json")).text())
  const openTuiVersion = typeof openTuiPkg.version === "string" ? openTuiPkg.version : "0.9.13"

  const entries = await readdir(openTuiDir)
  let copiedFfmpegLicense = false
  let copiedFfmpegSource = false
  for (const entry of entries) {
    if (!/^(?:LICENSE(?:-[^/]+)?|FFMPEG-SOURCE\.md|PATENTS-[^/]+|AUTHORS-[^/]+)$/.test(entry)) continue
    const destName = entry === "LICENSE" ? "LICENSE-OPENTUI" : entry
    if (entry === "FFMPEG-SOURCE.md") {
      const upstreamText = await Bun.file(path.join(openTuiDir, entry)).text()
      const addendum = [
        "",
        "## Upstream OpenTUI Repository, Relinking & Patent Notice",
        "",
        `- OpenTUI repository: https://github.com/anomalyco/opentui (tag \`v${openTuiVersion}\`)`,
        "- LGPL-2.1 §6 relinking: Clone OpenTUI at the pinned tag above, replace or modify the FFmpeg 9.0.2 source under `packages/native/scripts/build-ffmpeg.ts`, and rebuild `libopentui` from source.",
        "- H.264/AAC patent & local-build-only notice: H.264/AVC and AAC decoding may be covered by third-party patents in certain jurisdictions. Local builds statically linking FFmpeg are strictly for personal use and are not licensed for redistribution.",
        "",
      ].join("\n")
      await Bun.write(path.join(licensesDir, destName), upstreamText.trimEnd() + "\n" + addendum)
      copiedFfmpegSource = true
    } else {
      await copyFile(path.join(openTuiDir, entry), path.join(licensesDir, destName))
      if (entry === "LICENSE-FFMPEG") copiedFfmpegLicense = true
    }
  }
  if (!copiedFfmpegLicense || !copiedFfmpegSource) {
    throw new Error(`Incomplete @opentui/${platformPkg} notices copied to ${licensesDir}`)
  }
}

async function compileExecutable(item: (typeof allTargets)[number]) {
  const release = process.env.BUN_COMPILE_RELEASE
  if (!release) return

  const platform = item.os === "win32" ? "windows" : item.os
  const name = [
    "bun",
    platform,
    item.arch === "arm64" ? "aarch64" : item.arch,
    item.abi,
    item.avx2 === false ? "baseline" : undefined,
  ]
    .filter(Boolean)
    .join("-")
  const cache = path.join(outdir, ".bun", release)
  const executable = path.join(cache, name, item.os === "win32" ? "bun.exe" : "bun")
  if (await Bun.file(executable).exists()) return executable

  await mkdir(cache, { recursive: true })
  const archive = path.join(cache, `${name}.zip`)
  const assets = await compileReleaseAssets(release)
  const url = assets.get(`${name}.zip`)
  if (!url) throw new Error(`Bun release ${release} does not include ${name}.zip`)
  const sumsUrl = assets.get("SHASUMS256.txt")
  if (!sumsUrl) throw new Error(`Bun release ${release} does not include SHASUMS256.txt`)
  const token = process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN
  const headers = { Accept: "application/octet-stream", ...(token ? { Authorization: `Bearer ${token}` } : {}) }
  const [response, sums] = await Promise.all([fetch(url, { headers }), fetch(sumsUrl, { headers })])
  if (!response.ok) throw new Error(`Failed to download ${name} from Bun release ${release}: ${response.status}`)
  if (!sums.ok) throw new Error(`Failed to download Bun release ${release} checksums: ${sums.status}`)
  const expected = (await sums.text())
    .split("\n")
    .find((line) => line.trimEnd().endsWith(`  ${name}.zip`))
    ?.split(/\s+/)[0]
  if (!expected) throw new Error(`Missing checksum for ${name}.zip in Bun release ${release}`)
  // Stream to disk instead of `Bun.write(archive, response)`: passing the Response object
  // hangs forever if it gets GC'd mid-download (https://github.com/oven-sh/bun/issues/40278).
  const hash = createHash("sha256")
  const sink = Bun.file(archive).writer()
  for await (const chunk of response.body!) {
    hash.update(chunk)
    await sink.write(chunk)
  }
  await sink.end()
  if (hash.digest("hex") !== expected) {
    await rm(archive)
    throw new Error(`Checksum mismatch for ${name}.zip in Bun release ${release}`)
  }
  await $`unzip -oq ${archive} -d ${cache}`
  await rm(archive)
  return executable
}

function compileReleaseAssets(release: string) {
  const existing = releaseAssets.get(release)
  if (existing) return existing
  const token = process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN
  // Beta builds each CLI in its own job; authenticated requests avoid the per-IP limit on shared runners.
  const pending = fetch(`https://api.github.com/repos/oven-sh/bun/releases/tags/${release}?cache=${Date.now()}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  })
    .then(async (response) => {
      if (!response.ok) throw new Error(`Failed to resolve Bun release ${release}: ${response.status}`)
      const data: unknown = await response.json()
      if (typeof data !== "object" || data === null || !("assets" in data) || !Array.isArray(data.assets)) {
        throw new Error(`Bun release ${release} returned invalid metadata`)
      }
      return new Map(
        data.assets
          .filter(
            (asset): asset is { name: string; url: string } =>
              typeof asset === "object" &&
              asset !== null &&
              "name" in asset &&
              typeof asset.name === "string" &&
              "url" in asset &&
              typeof asset.url === "string",
          )
          .map((asset) => [asset.name, asset.url]),
      )
    })
    .catch((error) => {
      releaseAssets.delete(release)
      throw error
    })
  releaseAssets.set(release, pending)
  return pending
}

function targetName(item: (typeof allTargets)[number]) {
  return [
    binary,
    item.os === "win32" ? "windows" : item.os,
    item.arch,
    item.avx2 === false ? "baseline" : undefined,
    item.abi,
  ]
    .filter(Boolean)
    .join("-")
}
