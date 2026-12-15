import { $ } from "bun"
import { copyFile, mkdir, readdir } from "node:fs/promises"
import path from "node:path"
import { promisify } from "node:util"
import { brotliCompress, constants } from "node:zlib"
import { AppArchive } from "../src/app-archive"
import { collectFiles } from "./files"

/** Keep the embedded web archive, standalone CLI and app helper on the same notice set. */
export async function copyDistributionNotices(repoRoot: string, distDir: string, web = false) {
  const licensesDir = path.join(distDir, "licenses")
  await mkdir(licensesDir, { recursive: true })
  for (const file of ["LICENSE", "NOTICE", "THIRD_PARTY_LICENSES.txt"]) {
    await copyFile(path.join(repoRoot, file), path.join(distDir, file))
    await copyFile(path.join(repoRoot, file), path.join(licensesDir, file))
  }
  await copyFile(path.join(repoRoot, "packages/ui/src/motion/LICENSE"), path.join(licensesDir, "LICENSE-MOTION"))

  const fontNotices: [string, string][] = [
    ["packages/ui/node_modules/katex/LICENSE", "LICENSE-KATEX"],
    ["packages/app/src/settings/about/notices/nerd-fonts-licenses.txt", "nerd-fonts-licenses.txt"],
    ["packages/app/src/assets/fonts/OpenMono-OFL.txt", "OpenMono-OFL.txt"],
    ["packages/ui/src/assets/fonts/Inter-OFL.txt", "Inter-OFL.txt"],
    ["packages/ui/src/assets/fonts/JetBrainsMono-OFL.txt", "JetBrainsMono-OFL.txt"],
    ["packages/app/src/settings/about/notices/nerd-fonts-notice.txt", "nerd-fonts-notice.txt"],
    ["packages/app/src/settings/about/notices/betteroffice-notice.txt", "betteroffice-notice.txt"],
    ["packages/app/src/settings/about/notices/apache-2.0.txt", "apache-2.0.txt"],
  ]
  const office = "packages/gui-plugins/node_modules/@betteroffice/fonts/LICENSES"
  for (const file of await readdir(path.join(repoRoot, office))) {
    if (/^OFL-[a-zA-Z0-9-]+\.txt$/.test(file)) fontNotices.push([path.join(office, file), file])
  }
  for (const [srcRel, destName] of fontNotices) {
    const source = path.join(repoRoot, srcRel)
    await copyFile(source, path.join(licensesDir, destName))
    if (web) await copyFile(source, path.join(distDir, "_assets", destName))
  }
}

export async function buildAppArchive(channel: string, version: string, options?: { skipBuild?: boolean }) {
  if (options?.skipBuild) return AppArchive.encode([])
  const root = path.resolve(import.meta.dirname, "../../app")
  await $`bun run build`.cwd(root).env({
    ...process.env,
    OPENCODE_CHANNEL: channel,
    VITE_OPENCODE_SERVER_MODE: "origin",
    VITE_OPENCODE_VERSION: version,
  })
  await copyDistributionNotices(path.resolve(root, "../.."), path.join(root, "dist"), true)
  return AppArchive.encode(
    await Promise.all(
      (await collectFiles(path.join(root, "dist")))
        .map((key) => key.replaceAll(path.sep, "/"))
        .filter((key) => !key.endsWith(".map"))
        .toSorted()
        .map(async (key) => {
          const body = Buffer.from(await Bun.file(path.join(root, "dist", key)).arrayBuffer())
          // Independent entries let the server materialize only assets the browser requests.
          return [key, await compress(body, channel)] as const
        }),
    ),
  )
}

// The assets compress once per release, so they take brotli's best quality: about 11% smaller than quality 6 for the
// web UI. Each runs on the thread pool, which keeps the build to about a minute. Beta and local source builds keep
// quality 6, which takes a few seconds.
function compress(body: Buffer, channel: string) {
  return promisify(brotliCompress)(body, {
    params: {
      [constants.BROTLI_PARAM_QUALITY]: channel === "beta" || channel === "local" ? 6 : 11,
      [constants.BROTLI_PARAM_SIZE_HINT]: body.length,
    },
  })
}
