import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import type { Plugin } from "vite"
import manifest from "./manifest.json" with { type: "json" }

const FAVICON_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../ui/src/assets/favicon")

const ICON_ASSETS = [
  { name: "favicon.ico", type: "image/x-icon" },
  { name: "favicon.svg", type: "image/svg+xml" },
  { name: "apple-touch-icon.png", type: "image/png" },
  { name: "web-app-manifest-192x192.png", type: "image/png" },
  { name: "web-app-manifest-512x512.png", type: "image/png" },
] as const

/**
 * Self-contained pure monochrome icon plugin for ocgnull (zero packages/desktop dependency).
 */
export function icons(_channel: string): Plugin {
  const prefix = "icons/ocgnull"
  const iconFiles = ICON_ASSETS.map(({ name, type }) => ({
    fileName: `${prefix}/${name}`,
    source: fs.readFileSync(path.join(FAVICON_DIR, name)),
    type,
  }))

  let base = "/"

  const webManifest = () => ({
    fileName: "site.webmanifest",
    source: JSON.stringify({
      ...manifest,
      name: "ocgnull",
      short_name: "ocgnull",
      background_color: "#000000",
      theme_color: "#000000",
      id: base,
      start_url: base,
      scope: base,
      icons: [
        { src: `${base}${prefix}/favicon.svg`, sizes: "any", type: "image/svg+xml" },
        ...manifest.icons.map((icon) => ({ ...icon, src: `${base}${prefix}${icon.src}` })),
      ],
    }),
    type: "application/manifest+json",
  })

  const files = () => [...iconFiles, webManifest()]

  return {
    name: "ocgnull-app:icons",
    configResolved(config) {
      base = config.base
    },
    generateBundle() {
      files().forEach((file) => this.emitFile({ type: "asset", fileName: file.fileName, source: file.source }))
    },
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const file = files().find((file) => `${base}${file.fileName}` === request.url?.split("?")[0])
        if (!file) return next()
        response.setHeader("Content-Type", file.type)
        response.end(file.source)
      })
    },
    transformIndexHtml: {
      order: "pre",
      handler(html) {
        return html
          .replace("%OPENCODE_FAVICON%", `${base}${prefix}/favicon.ico`)
          .replace("%OPENCODE_APPLE_TOUCH_ICON%", `${base}${prefix}/apple-touch-icon.png`)
      },
    },
  }
}
