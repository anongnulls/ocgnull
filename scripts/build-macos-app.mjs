#!/usr/bin/env node
/**
 * Builds the zero-Electron native macOS Cocoa / WKWebView `ocgnull.app` bundle
 * wrapping the compiled standalone `ocgnull` CLI/server binary using pure native
 * macOS tooling (`clang`, `xcrun actool`, `qlmanage`, `sips`, `iconutil`),
 * and optionally copies it into OCGNULL_APP_INSTALL_DIR.
 */
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

if (process.platform !== "darwin") {
  console.log("Skipping ocgnull.app build on non-macOS host.")
  process.exit(0)
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const INSTALL = process.argv.includes("--install") && process.env.OCGNULL_SKIP_APP_INSTALL !== "1"
const installDir = process.env.OCGNULL_APP_INSTALL_DIR
if (INSTALL && !installDir?.trim()) {
  throw new Error("Set OCGNULL_APP_INSTALL_DIR to choose a destination for ocgnull.app.")
}
const destination = INSTALL ? path.resolve(installDir, "ocgnull.app") : null
if (destination && fs.lstatSync(destination, { throwIfNoEntry: false })) {
  throw new Error(`Refusing to overwrite ${destination}`)
}
const arch = process.arch === "arm64" ? "arm64" : "x64"
const cliBin = path.join(ROOT, "packages", "cli", "dist", `cli-darwin-${arch}`, "bin", "ocgnull")
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf-8"))
const version = pkg.version || "2.5.1"

if (!fs.existsSync(cliBin)) {
  console.error(`FAIL: Compiled ocgnull CLI binary not found at ${cliBin}. Run 'just build' first.`)
  process.exit(1)
}

const appDir = path.join(ROOT, "packages", "cli", "dist", "ocgnull.app")
const contentsDir = path.join(appDir, "Contents")
const macosDir = path.join(contentsDir, "MacOS")
const helpersDir = path.join(contentsDir, "Helpers")
const resourcesDir = path.join(contentsDir, "Resources")

fs.rmSync(appDir, { recursive: true, force: true })
fs.mkdirSync(macosDir, { recursive: true })
fs.mkdirSync(helpersDir, { recursive: true })
fs.mkdirSync(resourcesDir, { recursive: true })

// 1. Compile native Objective-C Cocoa + WKWebView shell
const mainM = path.join(ROOT, "macos", "main.m")
const appBin = path.join(macosDir, "ocgnull-app")
console.log(`Compiling native macOS shell -> ${path.relative(ROOT, appBin)}`)
execFileSync(
  "clang",
  [
    "-fobjc-arc",
    "-O2",
    "-Wall",
    "-Wextra",
    "-mmacosx-version-min=14.0",
    mainM,
    "-framework",
    "Cocoa",
    "-framework",
    "WebKit",
    "-framework",
    "QuartzCore",
    "-framework",
    "Security",
    "-o",
    appBin,
  ],
  { cwd: ROOT, stdio: "inherit" },
)
execFileSync("strip", ["-x", appBin], { stdio: "inherit" })

// 2. Bundle standalone ocgnull CLI/server binary inside Contents/Helpers/ocgnull
const bundledCli = path.join(helpersDir, "ocgnull")
fs.copyFileSync(cliBin, bundledCli)
fs.chmodSync(bundledCli, 0o755)

// 2a. Copy unmodified externalized @anthropic-ai/claude-agent-sdk next to Contents/Helpers/ocgnull
const cliDistDir = path.dirname(path.dirname(cliBin))
const externalSdkSrc = path.join(cliDistDir, "node_modules", "@anthropic-ai", "claude-agent-sdk")
if (!fs.existsSync(path.join(externalSdkSrc, "package.json"))) {
  console.error(`FAIL: Externalized @anthropic-ai/claude-agent-sdk not found at ${externalSdkSrc}. Run 'just build' first.`)
  process.exit(1)
}
const externalSdkDest = path.join(helpersDir, "node_modules", "@anthropic-ai", "claude-agent-sdk")
fs.mkdirSync(path.dirname(externalSdkDest), { recursive: true })
fs.cpSync(externalSdkSrc, externalSdkDest, {
  recursive: true,
  dereference: true,
  filter: (source) => {
    const rel = path.relative(externalSdkSrc, source)
    if (!rel) return true
    const segments = rel.split(path.sep)
    if (segments.includes("node_modules")) return false
    if (segments.some((seg) => seg.startsWith("claude-agent-sdk-"))) return false
    return true
  },
})

// 2b. Copy license and third-party notices into Contents/Resources/ and Contents/Resources/licenses/
const appLicensesDir = path.join(resourcesDir, "licenses")
fs.mkdirSync(appLicensesDir, { recursive: true })
for (const file of ["LICENSE", "NOTICE", "THIRD_PARTY_LICENSES.txt"]) {
  const src = path.join(cliDistDir, file)
  if (fs.existsSync(src)) {
    fs.copyFileSync(src, path.join(resourcesDir, file))
    fs.copyFileSync(src, path.join(appLicensesDir, file))
  }
}
const cliLicensesDir = path.join(cliDistDir, "licenses")
if (fs.existsSync(cliLicensesDir)) {
  for (const entry of fs.readdirSync(cliLicensesDir)) {
    const src = path.join(cliLicensesDir, entry)
    if (fs.statSync(src).isFile()) fs.copyFileSync(src, path.join(appLicensesDir, entry))
  }
}

// 3. Build pure monochrome macOS icon via native `xcrun actool` -> Assets.car + ocgnull.icns
const iconBundleSrc = path.join(ROOT, "macos", "resources", "ocgnull.icon")
const svgIcon = path.join(ROOT, "macos", "resources", "ocgnull.svg")
let hasCar = false
let hasIcns = false
const tmpIconDir = fs.mkdtempSync(path.join(os.tmpdir(), "ocgnull-icon-"))
try {
  if (fs.existsSync(iconBundleSrc)) {
    const actoolPlist = path.join(tmpIconDir, "assetcatalog_generated_info.plist")
    try {
      execFileSync(
        "xcrun",
        [
          "actool",
          iconBundleSrc,
          "--compile",
          resourcesDir,
          "--output-format",
          "human-readable-text",
          "--notices",
          "--warnings",
          "--errors",
          "--output-partial-info-plist",
          actoolPlist,
          "--app-icon",
          "ocgnull",
          "--include-all-app-icons",
          "--enable-on-demand-resources",
          "NO",
          "--development-region",
          "en",
          "--target-device",
          "mac",
          "--minimum-deployment-target",
          "14.0",
          "--platform",
          "macosx",
        ],
        { stdio: "inherit" },
      )
      hasCar = fs.existsSync(path.join(resourcesDir, "Assets.car"))
      hasIcns = fs.existsSync(path.join(resourcesDir, "ocgnull.icns"))
    } catch (err) {
      console.warn(`Warning: actool skipped (${err instanceof Error ? err.message : String(err)})`)
    }
  }

  if (!hasIcns && fs.existsSync(svgIcon)) {
    // Pure macOS built-in fallback: render full-plate SVG via qlmanage -> sips -> iconutil
    execFileSync("qlmanage", ["-t", "-s", "1024", "-o", tmpIconDir, svgIcon], { stdio: "pipe" })
    const renderedPng = path.join(tmpIconDir, `${path.basename(svgIcon)}.png`)
    if (fs.existsSync(renderedPng)) {
      const iconsetDir = path.join(tmpIconDir, "ocgnull.iconset")
      fs.mkdirSync(iconsetDir, { recursive: true })
      const sizes = [
        [16, "icon_16x16.png"],
        [32, "icon_16x16@2x.png"],
        [32, "icon_32x32.png"],
        [64, "icon_32x32@2x.png"],
        [128, "icon_128x128.png"],
        [256, "icon_128x128@2x.png"],
        [256, "icon_256x256.png"],
        [512, "icon_256x256@2x.png"],
        [512, "icon_512x512.png"],
        [1024, "icon_512x512@2x.png"],
      ]
      for (const [px, name] of sizes) {
        execFileSync("sips", ["-z", String(px), String(px), renderedPng, "--out", path.join(iconsetDir, name)], {
          stdio: "pipe",
        })
      }
      execFileSync("iconutil", ["-c", "icns", iconsetDir, "-o", path.join(resourcesDir, "ocgnull.icns")], {
        stdio: "pipe",
      })
      hasIcns = true
    }
  }
} catch (err) {
  console.warn(`Warning: icon generation skipped (${err instanceof Error ? err.message : String(err)})`)
} finally {
  fs.rmSync(tmpIconDir, { recursive: true, force: true })
}

// 4. Write hardened Info.plist (strictly local networking only)
const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleDisplayName</key>
  <string>ocgnull</string>
  <key>CFBundleExecutable</key>
  <string>ocgnull-app</string>
  <key>CFBundleIdentifier</key>
  <string>dev.ocgnull.app</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>ocgnull</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${version}</string>
  <key>CFBundleVersion</key>
  <string>${version}</string>
  ${hasIcns ? "<key>CFBundleIconFile</key>\n  <string>ocgnull</string>" : ""}
  ${hasCar || hasIcns ? "<key>CFBundleIconName</key>\n  <string>ocgnull</string>" : ""}
  <key>LSMinimumSystemVersion</key>
  <string>14.0</string>
  <key>NSHumanReadableCopyright</key>
  <string>Copyright (c) 2025 opencode. Copyright (c) 2026 ocgnull contributors. MIT License (see Contents/Resources/NOTICE and THIRD_PARTY_LICENSES.txt).</string>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSSupportsAutomaticGraphicsSwitching</key>
  <true/>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsArbitraryLoads</key>
    <false/>
    <key>NSAllowsLocalNetworking</key>
    <true/>
  </dict>
</dict>
</plist>
`
fs.writeFileSync(path.join(contentsDir, "Info.plist"), plist, "utf-8")

// 5. Ad-hoc codesign bundle & run native security self-test
const signIdentity = process.env.OCGNULL_CODESIGN_IDENTITY?.trim() || "-"
execFileSync("codesign", ["--force", "--deep", "--sign", signIdentity, appDir], { stdio: "inherit" })
execFileSync("codesign", ["--verify", "--deep", "--strict", appDir], { stdio: "inherit" })
execFileSync(appBin, ["--self-test"], { stdio: "inherit" })
console.log(`Built native macOS app -> ${path.relative(ROOT, appDir)} (Assets.car=${hasCar}, ocgnull.icns=${hasIcns})`)

// 6. Verify a separate copy before installing. Never replace an existing bundle.
if (destination) {
  const parent = path.dirname(destination)
  fs.mkdirSync(parent, { recursive: true })
  const staging = fs.mkdtempSync(path.join(parent, ".ocgnull-"))
  try {
    const staged = path.join(staging, "ocgnull.app")
    execFileSync("ditto", [appDir, staged], { stdio: "inherit" })
    execFileSync("codesign", ["--verify", "--deep", "--strict", staged], { stdio: "inherit" })
    // Reserve the name exclusively, including against dangling symlinks.
    fs.mkdirSync(destination)
    try {
      fs.renameSync(staged, destination)
    } catch (error) {
      fs.rmdirSync(destination)
      throw error
    }
  } finally {
    fs.rmSync(staging, { recursive: true, force: true })
  }
  console.log(`Installed ${destination}`)
}
