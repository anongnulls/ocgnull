#!/usr/bin/env node
/**
 * Fail-closed static privacy, manifest, lockfile, bundle, pure monochrome,
 * personal-leak, IP provenance, and Trojan-Source Unicode audit for ocgnull.
 */
import { createHash } from "node:crypto"
import { createRequire } from "node:module"
import { inspectRepository, firewallLiterals, validateSpdxMitLicense, webFontSource, verifyNoticeCopy } from "./audit-repository.mjs"
import { auditColors } from "./audit-colors.mjs"
import { auditLocales } from "./audit-locales.mjs"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const ALLOW_MISSING_DIST = process.argv.includes("--allow-missing-dist")
const failures = []
const checks = []

function pass(msg) {
  checks.push(`PASS: ${msg}`)
}
function fail(msg) {
  failures.push(`FAIL: ${msg}`)
}

function readJson(rel) {
  const full = path.join(ROOT, rel)
  if (!fs.existsSync(full)) {
    fail(`Missing required JSON file: ${rel}`)
    return null
  }
  return JSON.parse(fs.readFileSync(full, "utf-8"))
}

function sha256File(full) {
  return createHash("sha256").update(fs.readFileSync(full)).digest("hex")
}

function walkFiles(dir, predicate = () => true) {
  const out = []
  if (!fs.existsSync(dir)) return out
  const stack = [dir]
  while (stack.length > 0) {
    const cur = stack.pop()
    for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
      if (ent.name === ".git" || ent.name === "node_modules") continue
      const full = path.join(cur, ent.name)
      if (ent.isDirectory()) stack.push(full)
      else if (ent.isFile() && predicate(full)) out.push(full)
    }
  }
  return out
}

const { strip, files } = inspectRepository()
const banned = new Set(strip.bannedDependencies.js)
const bannedRust = new Set(strip.bannedDependencies.rust ?? [])
const domains = new RegExp(
  "(?<![a-z0-9_-])(?:" + strip.bannedDomains.map((domain) =>
    domain.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + (domain.endsWith("-") ? "" : "(?![a-z0-9_-])")
  ).join("|") + ")", "i",
)
function checkDependencies(pkg, rel) {
  for (const section of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies", "catalog"]) {
    const deps = pkg[section] ?? (section === "catalog" ? pkg.workspaces?.catalog : undefined)
    if (deps === undefined) continue
    if (!deps || typeof deps !== "object" || Array.isArray(deps)) throw new Error("Invalid " + section + " in " + rel)
    for (const [name, spec] of Object.entries(deps)) {
      const alias = /^npm:((?:@[^/]+\/)?[^@]+)/.exec(spec)?.[1]
      if (banned.has(name) || banned.has(alias)) fail("Banned dependency in " + rel + ": " + name)
    }
  }
}

const packageFiles = files.filter((file) => path.basename(file) === "package.json")
for (const rel of packageFiles) {
  const pkg = readJson(rel)
  if (!pkg) continue
  checkDependencies(pkg, rel)
  const isWorkspacePkg =
    rel === "package.json" ||
    rel.startsWith("packages/") ||
    rel.startsWith("vendor/")
  if (isWorkspacePkg && !/(?:^|\/)(?:test|tests|fixtures|fixture|e2e)\//.test(rel)) {
    if (pkg.private !== true) {
      fail("Workspace package missing private: true: " + rel + " (" + (pkg.name ?? "unnamed") + ")")
    }
    if (pkg.publishConfig !== undefined) {
      fail("Workspace package must not declare publishConfig: " + rel + " (" + (pkg.name ?? "unnamed") + ")")
    }
  }
}
pass("Root and all workspace package.json manifests declare private: true with no publishConfig")

// Audit all tracked Cargo.toml manifests to ensure crates cannot be published accidentally.
const cargoManifests = files.filter((file) => path.basename(file) === "Cargo.toml")
for (const rel of cargoManifests) {
  const text = fs.readFileSync(path.join(ROOT, rel), "utf8")
  const pkgMatch = /^\[package\]([\s\S]*?)(?:^\[|\Z)/m.exec(text)
  if (pkgMatch && !/^\s*publish\s*=\s*false\b/m.test(pkgMatch[1])) {
    fail("Cargo.toml [package] missing publish = false: " + rel)
  }
}
pass(`Inspected ${cargoManifests.length} Cargo.toml manifest(s) for publish = false`)

const { parse } = createRequire(path.join(ROOT, "packages/cli/package.json"))("jsonc-parser")
const issues = []
const lock = parse(fs.readFileSync(path.join(ROOT, "bun.lock"), "utf8"), issues, { allowTrailingComma: true })
if (issues.length || lock?.lockfileVersion !== 2 || !Object.keys(lock.packages ?? {}).length)
  throw new Error("Missing or incomplete Bun lockfile")
for (const key of ["", "packages/app", "packages/cli", "packages/core", "packages/server", "packages/tui", "packages/ui", "packages/util"]) {
  const name = key ? key + "/package.json" : "package.json"
  if (!lock.workspaces[key]?.name || lock.workspaces[key].name !== readJson(name).name)
    fail("Missing or inconsistent workspace in bun.lock: " + name)
}
checkDependencies(lock, "bun.lock")
for (const [name, pkg] of Object.entries(lock.workspaces)) checkDependencies(pkg, "bun.lock:" + name)
for (const [id, record] of Object.entries(lock.packages)) {
  if (!Array.isArray(record) || typeof record[0] !== "string") throw new Error("Invalid package in bun.lock: " + id)
  const name = /^((?:@[^/]+\/)?[^@]+)@/.exec(record[0])?.[1]
  if (!name || banned.has(name) || banned.has(id)) fail("Invalid or banned package in bun.lock: " + id)
}

// Audit all tracked Cargo.lock files (fail closed on empty/banned crates).
const cargoLocks = files.filter((file) => path.basename(file) === "Cargo.lock")
for (const rel of cargoLocks) {
  const text = fs.readFileSync(path.join(ROOT, rel), "utf8")
  const crateNames = [...text.matchAll(/^\[\[package\]\][\s\S]*?^name\s*=\s*"([^"]+)"/gm)].map((m) => m[1])
  if (crateNames.length === 0) {
    fail("Empty or unparseable Cargo.lock: " + rel)
  }
  for (const crate of crateNames) {
    if (bannedRust.has(crate)) fail("Banned Rust crate in " + rel + ": " + crate)
  }
}
pass(`Inspected ${cargoLocks.length} Cargo.lock file(s) with 0 banned crates`)
console.log("Inspected " + packageFiles.length + " manifests and " + Object.keys(lock.packages).length + " Bun records.")

{
  const licensePath = path.join(ROOT, "LICENSE")
  if (!fs.existsSync(licensePath)) {
    fail("Missing root LICENSE file")
  } else {
    try {
      validateSpdxMitLicense(fs.readFileSync(licensePath, "utf8"))
      pass("Root LICENSE matches canonical SPDX MIT text")
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error))
    }
  }
  const noticePath = path.join(ROOT, "NOTICE")
  if (!fs.existsSync(noticePath) || fs.statSync(noticePath).size < 50) {
    fail("Missing or empty root NOTICE file")
  } else {
    pass("Root NOTICE present and non-empty")
  }
  const noticesPath = path.join(ROOT, "THIRD_PARTY_LICENSES.txt")
  if (!fs.existsSync(noticesPath) || fs.statSync(noticesPath).size < 100) {
    fail("Missing or empty root THIRD_PARTY_LICENSES.txt")
  } else {
    const noticesText = fs.readFileSync(noticesPath, "utf8")
    const parser = fs.readFileSync(path.join(ROOT, "packages/ai/src/protocols/utils/partial-json.ts"), "utf8")
    const attribution = parser.split(" */", 1)[0].split(/\r?\n/).slice(1).map((line) => line.slice(3)).join("\n")
    if (!attribution.includes("Copyright (c) 2023 Promplate Dev Team") || !noticesText.includes(attribution)) {
      fail("THIRD_PARTY_LICENSES.txt must include the complete partial-json attribution and MIT license")
    }
    for (const credit of [
      "partial-json-options.ts", "@problems/motion", "Kit Langton", "QuietGate", "VoiceSessionSearch",
      "VoiceDelegator.swift", "Copyright (c) 2013-2020 Khan Academy and other contributors",
    ]) {
      if (!noticesText.includes(credit)) fail("Missing adaptation or font credit: " + credit)
    }
    const openTui = noticesText.split(/\r?\n/).filter((line) => line.includes("`@opentui/core`"))
    if (openTui.length !== 1 || !openTui[0].includes("MIT License") || openTui[0].includes("LGPL")) {
      fail("Separate OpenTUI JavaScript MIT attribution from the native platform license")
    }
    const mcpLines = noticesText
      .split(/\r?\n/)
      .filter((line) => /@modelcontextprotocol\/(?:client|core|server)\b/.test(line))
    const hasMcpApache = mcpLines.some(
      (line) =>
        line.includes("@modelcontextprotocol/client") &&
        line.includes("@modelcontextprotocol/core") &&
        line.includes("@modelcontextprotocol/server") &&
        /Apache-2\.0/i.test(line),
    )
    const mislabelsMcpMit = mcpLines.some((line) => /\bMIT\b/.test(line) && !/Apache-2\.0/i.test(line))
    if (!hasMcpApache || mislabelsMcpMit) {
      fail("THIRD_PARTY_LICENSES.txt must attribute @modelcontextprotocol/{client,core,server} as Apache-2.0")
    }
    const patchFiles = files.filter((f) => f.startsWith("patches/") && f.endsWith(".patch"))
    const apachePatched = new Set([
      "@ai-sdk/openai-compatible",
      "@modelcontextprotocol/client",
      "@pierre/trees",
      "@silvia-odwyer/photon-node",
      "gcp-metadata",
    ])
    for (const pf of patchFiles) {
      const base = path.basename(pf, ".patch")
      const decoded = decodeURIComponent(base)
      const pkgName = decoded.replace(/@[^@]+$/, "")
      if (!pkgName) continue
      let isApache = apachePatched.has(pkgName)
      if (!isApache) {
        try {
          const req = createRequire(path.join(ROOT, "package.json"))
          const pkgJsonPath = req.resolve(`${pkgName}/package.json`)
          const depPkg = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8"))
          if (typeof depPkg.license === "string" && /Apache-2\.0/i.test(depPkg.license)) {
            isApache = true
          }
        } catch {
          // Package may be workspace-nested or not resolved from root.
        }
      }
      if (isApache && !noticesText.includes(pkgName)) {
        fail(`Patched Apache-2.0 dependency ${pkgName} (${pf}) missing modification notice in THIRD_PARTY_LICENSES.txt`)
      }
    }
    pass("Root THIRD_PARTY_LICENSES.txt present, non-empty, and documents all patched Apache-2.0 dependencies")
  }
  for (const entry of strip.allowedSourceOnlyExternalDeps ?? []) {
    for (const extFile of entry.externalizedIn ?? []) {
      const content = fs.readFileSync(path.join(ROOT, extFile), "utf8")
      if (!content.includes(entry.package)) {
        fail(`Externalized dependency ${entry.package} is not referenced as external in ${extFile}`)
      }
    }
  }
  const artifactHandlerPath = path.join(ROOT, "packages/server/src/handlers/artifact.ts")
  if (fs.existsSync(artifactHandlerPath)) {
    const artifactSrc = fs.readFileSync(artifactHandlerPath, "utf8")
    if (/["']access-control-allow-origin["']\s*:\s*["']\*["']/i.test(artifactSrc)) {
      fail("packages/server/src/handlers/artifact.ts must not set wildcard Access-Control-Allow-Origin: *")
    }
    if (!artifactSrc.includes("connect-src 'none'") || !artifactSrc.includes("form-action 'none'")) {
      fail("packages/server/src/handlers/artifact.ts CSP must restrict connect-src 'none' and form-action 'none'")
    }
  }
}

// Check all vendored directories have a LICENSE/COPYING file and are registered in allowedVendorDirs.
{
  const allowedVendors = new Set(strip.allowedVendorDirs ?? [])
  // This port is under src/, outside the conventional vendor paths.
  const vendorRoots = new Set(["packages/ui/src/motion"])
  const uiLicense = fs.readFileSync(path.join(ROOT, "packages/ui/LICENSE"))
  validateSpdxMitLicense(uiLicense.toString())
  const motionLicense = fs.readFileSync(path.join(ROOT, "packages/ui/src/motion/LICENSE"))
  verifyNoticeCopy(uiLicense, motionLicense, "packages/ui/src/motion/LICENSE")
  for (const rel of files) {
    const parts = rel.split("/")
    for (let i = 0; i < parts.length - 1; i++) {
      if ((parts[i] === "vendor" || parts[i] === "third_party" || parts[i] === "deps") && i + 1 < parts.length - 1) {
        vendorRoots.add(parts.slice(0, i + 2).join("/"))
      }
    }
    if (path.basename(rel).toUpperCase() === "UPSTREAM.MD" && parts.length > 1) {
      vendorRoots.add(parts.slice(0, -1).join("/"))
    }
  }
  for (const vdir of allowedVendors) {
    vendorRoots.add(vdir)
  }
  for (const vdir of [...vendorRoots].sort()) {
    const abs = path.join(ROOT, vdir)
    if (!fs.lstatSync(abs, { throwIfNoEntry: false })?.isDirectory()) {
      fail("Missing vendored directory: " + vdir)
      continue
    }
    if (!allowedVendors.has(vdir)) {
      fail("Unregistered vendored directory missing from strip-manifest.json allowedVendorDirs: " + vdir)
    }
    const entries = fs.readdirSync(abs)
    const hasLicense = entries.some((name) => {
      const upper = name.toUpperCase()
      return (upper.startsWith("LICENSE") || upper.startsWith("COPYING")) && fs.lstatSync(path.join(abs, name)).isFile()
    })
    if (!hasLicense) {
      fail("Vendored directory missing LICENSE/COPYING file: " + vdir)
    }
  }
  pass(`Verified ${vendorRoots.size} vendored director(y/ies) are registered and carry LICENSE files`)
}

// Verify all checked-in binaries/fonts/media are pinned in pinnedBinaryDigests and fonts carry adjacent OFL/LICENSE files.
const pinnedDigests = strip.pinnedBinaryDigests ?? {}
const pinnedExt = /\.(?:wasm|node|so|dylib|dll|exe|pdf|woff2?|ttf|otf|mp3|wav|mp4|png|jpe?g|gif|webp|ico)$/i
const fontExt = /\.(?:woff2?|ttf|otf)$/i
let pinnedChecked = 0
for (const rel of files) {
  if (!pinnedExt.test(rel)) continue
  const base = path.basename(rel).toLowerCase()
  if (base === "doom.wasm" || base === "anomaly-w9.pdf") {
    fail("Banned binary tracked in repository: " + rel)
  }
  const full = path.join(ROOT, rel)
  const expected = pinnedDigests[rel]
  if (!expected) {
    fail("Tracked binary/font/media missing from strip-manifest.json pinnedBinaryDigests: " + rel)
  } else {
    const actual = sha256File(full)
    if (actual !== expected) {
      fail(`pinnedBinaryDigests SHA-256 mismatch for ${rel} (expected ${expected.slice(0, 12)}, got ${actual.slice(0, 12)})`)
    }
    pinnedChecked++
  }
  if (fontExt.test(rel)) {
    const dir = path.dirname(full)
    const fontStem = path.basename(rel, path.extname(rel)).toLowerCase()
    const siblings = fs.readdirSync(dir)
    const hasMatchingLicense = siblings.some((name) => {
      const upper = name.toUpperCase()
      if (upper.startsWith("LICENSE")) return true
      if (!upper.endsWith("-OFL.TXT")) return false
      const familyPrefix = name.slice(0, -"-OFL.txt".length).toLowerCase()
      return familyPrefix.length > 0 && fontStem.startsWith(familyPrefix)
    })
    if (!hasMatchingLicense) {
      fail("Checked-in font missing matching adjacent <Family>-OFL.txt or LICENSE file: " + rel)
    }
  }
}
pass(`Verified ${pinnedChecked} pinned binary/font/media SHA-256 digests and adjacent font licenses`)

// Verify OFL font notices are not mislabeled as Apache License 2.0.
{
  const appNoticesPath = path.join(ROOT, "packages/app/src/settings/about/notices/notices.ts")
  if (fs.existsSync(appNoticesPath)) {
    const appNotices = fs.readFileSync(appNoticesPath, "utf8")
    if (appNotices.includes("@betteroffice/fonts") && appNotices.includes("Apache License 2.0")) {
      fail("packages/app/src/settings/about/notices/notices.ts mislabels @betteroffice/fonts as Apache License 2.0")
    }
  }
}

const inlineBase64Sourcemap = /sourceMappingURL=data:application\/json;[^ \t\r\n]*base64,/
const leakedProvenanceRegexes = [
  ["internal-anthropic-slack", /https?:\/\/anthropic\.slack\.com\//i],
  ["internal-slack-archive", /https?:\/\/(?!acme\.|example\.|test\.|workspace\.|myteam\.|team\.)[a-z0-9-]+\.slack\.com\/archives\//i],
  ["leaked-claude-code-env", /\b(?:CLAUDE_CODE_DISABLE_MOUSE|CLAUDE_CODE_ACCESSIBILITY|CLAUDE_CODE_SCROLL_SPEED)\b/],
  ["leaked-free-code-ref", /(?:ported from|See)\s+free-code(?:\/|\s)/i],
]
const bannedOAuthClientIds = [
  ["680186431664", "n77kagmc2shlutibutg718vdv027dpl1.apps.googleusercontent.com"].join("-"),
  ["Ov23li8twe", "Qw6odWQebz"].join(""),
  ["client_728290227f", "c048cc9262091a1ea197ea"].join(""),
  ["b1a6c5158156caac821fd1b30253ca8a", "cb52454a48fa744420e41889cb589f82"].join(""),
  ["fd180700a8f9c5d5557aca231632dd06", "11a1135a3bb510a741d5a988a3394fa7"].join(""),
  ["1d89f9fdb23ee96d4e603201f6861dab", "6e143c5c3c00469a018a2d94bdc03d4e"].join(""),
  ["Iv1.b507a08c", "87ecfe98"].join(""),
  ["SXYxLmI1MDdh", "MDhjODdlY2ZlOTg="].join(""),
  ["9d1c250a-e61b-44d9", "88ed-5944d1962f5e"].join("-"),
  ["GitHubCopilot", "Chat/"].join(""),
  ["copilot-", "chat/"].join(""),
  ["vscode-", "chat"].join(""),
]
const firewallPath = "packages/util/src/security/egress-firewall.ts"
const literals = firewallLiterals(fs.readFileSync(path.join(ROOT, firewallPath), "utf8"))
const binary = /\.(?:png|jpe?g|gif|webp|icns|car|ico|woff2?|ttf|otf|pdf|zip|gz|tar|node|so|dylib|exe|bin|db|sqlite|wasm|aac|mp3|mp4|wav)$/i
const fixture = /(?:^|\/)(?:test|tests|test-browser|fixtures|e2e|component-tests|lab|storybook)\/|\.(?:test|spec|lab)\.[cm]?[jt]sx?$/i
const source = /\.(?:[cm]?[jt]sx?|jsonc?|css|html?|sh|py|c|h|m|mm|swift|svg|txt|ya?ml|toml|rs)$/i
const bidi = /[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C\u{E0000}-\u{E007F}]/u
const personal = /(?:^|[\s"'\x60(])(?:\/(?:Users|home)\/[a-zA-Z0-9._-]+\/|[A-Za-z]:\\Users\\[a-zA-Z0-9._-]+\\)/
const home = os.homedir()
let scanned = 0
for (const rel of files) {
  const full = path.join(ROOT, rel)
  if (!fs.realpathSync(full).startsWith(ROOT + path.sep)) throw new Error("File outside repository: " + rel)
  if (binary.test(rel)) continue
  const text = new TextDecoder("utf-8", { fatal: true }).decode(fs.readFileSync(full))
  scanned++
  if (bidi.test(text)) fail("Unexpected Unicode control: " + rel)
  const isFixture = fixture.test(rel) || rel.endsWith("/playground-kit.tsx")
  if (rel !== "scripts/audit-privacy.mjs") {
    if (source.test(rel) && inlineBase64Sourcemap.test(text)) {
      fail("Inline base64 sourcemap found in tracked source: " + rel)
    }
    if (source.test(rel) && !rel.endsWith(".lock")) {
      for (const [label, rx] of leakedProvenanceRegexes) {
        if (label === "internal-slack-archive" && isFixture) continue
        if (rx.test(text)) {
          fail(`Leaked provenance marker (${label}) in: ${rel}`)
        }
      }
      for (const clientId of bannedOAuthClientIds) {
        if (text.includes(clientId)) {
          fail("Disallowed upstream-registered OAuth client ID or spoofed header in: " + rel)
        }
      }
    }
  }
  if (isFixture) {
    if (text.includes(home + "/")) fail("Personal reference in fixture: " + rel)
    continue
  }
  // Synthetic home in the Rust unit tests and explanatory path examples.
  const paths = text.replace(/\/Users\/me\//g, "")
  const sample = rel === "packages/process-daemon/src/daemon.rs" ? paths.replace(/\/home\/user\/\.local\/state\//g, "") : paths
  if (personal.test(sample)) fail("Personal host or path: " + rel)
  if (rel === "strip-manifest.json" || rel === "scripts/test-egress.mjs") continue
  if (rel.startsWith("packages/") && source.test(rel) && rel !== firewallPath && /\bBun\.fetch\s*\(/.test(text)) {
    fail("Direct Bun.fetch() bypasses globalThis.fetch egress guard in: " + rel)
  }
  if ((source.test(rel) || /\/src\/.*\.md$/.test(rel)) && domains.test(rel === firewallPath ? literals.source(text) : text)) fail("Banned domain: " + rel)
}
console.log("Checked " + scanned + " text files. Binary source assets excluded: " + (files.length - scanned))

function requireOutput(file, executable = false) {
  const full = path.join(ROOT, file)
  const stat = fs.lstatSync(full, { throwIfNoEntry: false })
  if (!stat?.isFile() || !stat.size || (executable && !(stat.mode & 0o111))) {
    fail("Missing or invalid build output: " + file)
    return false
  }
  return true
}

const web = "packages/app/dist"
const cli = "packages/cli/dist"
const targetDirName = "cli-" + process.platform + "-" + process.arch
const exe = cli + "/" + targetDirName + "/bin/ocgnull"
const app = cli + "/ocgnull.app/Contents"
if (!ALLOW_MISSING_DIST) {
  requireOutput(exe, true)
  const outputs = [web, cli + "/" + targetDirName]
  if (process.platform === "darwin") outputs.push(app + "/Resources")
  const checkCopies = (source, name, destinations) => {
    const original = fs.readFileSync(path.join(ROOT, source))
    for (const dir of destinations) {
      const rel = dir + "/" + name
      if (requireOutput(rel)) verifyNoticeCopy(original, fs.readFileSync(path.join(ROOT, rel)), rel)
    }
  }
  const licenses = outputs.map((dir) => dir + "/licenses")
  for (const name of ["LICENSE", "NOTICE", "THIRD_PARTY_LICENSES.txt"]) {
    checkCopies(name, name, [...outputs, ...licenses])
  }
  checkCopies("packages/ui/src/motion/LICENSE", "LICENSE-MOTION", licenses)
  const fontSources = new Map([
    ["LICENSE-KATEX", "packages/ui/node_modules/katex/LICENSE"],
    ["OpenMono-OFL.txt", "packages/app/src/assets/fonts/OpenMono-OFL.txt"],
    ["nerd-fonts-licenses.txt", "packages/app/src/settings/about/notices/nerd-fonts-licenses.txt"],
  ])
  const office = "packages/gui-plugins/node_modules/@betteroffice/fonts/LICENSES"
  for (const name of fs.readdirSync(path.join(ROOT, office))) {
    if (name.startsWith("OFL-")) fontSources.set(name, office + "/" + name)
  }
  const assets = web + "/_assets"
  for (const [name, source] of fontSources) checkCopies(source, name, [...licenses, assets])
  const fonts = fs.readdirSync(path.join(ROOT, assets)).filter((name) => fontExt.test(name))
  for (const name of fonts) {
    const { source, notice } = webFontSource(name)
    if (!fontSources.has(notice)) fail("No matching font license: " + name)
    const emitted = fs.readFileSync(path.join(ROOT, assets, name))
    if (!emitted.equals(fs.readFileSync(path.join(ROOT, source)))) fail("Unknown font data: " + name)
  }
  pass(`Verified ${fonts.length} emitted web fonts against source bytes and adjacent notices`)
  requireOutput(cli + "/" + targetDirName + "/node_modules/@anthropic-ai/claude-agent-sdk/package.json")
  const verifyExternalSdkDir = (sdkRelDir) => {
    const sdkAbs = path.join(ROOT, sdkRelDir)
    if (!fs.existsSync(sdkAbs)) return
    const stripped = new Set(
      (strip.allowedSourceOnlyExternalDeps ?? []).flatMap((e) =>
        (e.strippedOptionalDeps ?? []).map((d) => d.split("/").pop()),
      ),
    )
    const stack = [sdkAbs]
    while (stack.length > 0) {
      const cur = stack.pop()
      for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
        if (ent.name === "node_modules") {
          fail(`Copied external SDK must not contain nested node_modules: ${path.relative(ROOT, path.join(cur, ent.name))}`)
        }
        if (stripped.has(ent.name)) {
          fail(`Copied external SDK must not contain stripped optional platform package: ${path.relative(ROOT, path.join(cur, ent.name))}`)
        }
        if (ent.isDirectory()) stack.push(path.join(cur, ent.name))
      }
    }
  }
  verifyExternalSdkDir(cli + "/" + targetDirName + "/node_modules/@anthropic-ai/claude-agent-sdk")
  if (process.platform === "darwin") {
    verifyExternalSdkDir(app + "/Helpers/node_modules/@anthropic-ai/claude-agent-sdk")
  }
  const cliBinFiles = walkFiles(path.join(ROOT, cli, targetDirName, "bin"))
  const looseMaps = cliBinFiles.filter((f) => f.endsWith(".map"))
  if (looseMaps.length > 0) {
    fail(`Compiled CLI bin/ contains ${looseMaps.length} loose sourcemap file(s)`)
  } else {
    pass("Compiled CLI bin/ contains 0 loose sourcemap files")
  }
  if (process.platform === "darwin") {
    requireOutput(app + "/MacOS/ocgnull-app", true)
    requireOutput(app + "/Helpers/ocgnull", true)
    requireOutput(app + "/Helpers/node_modules/@anthropic-ai/claude-agent-sdk/package.json")
    if (requireOutput(app + "/Info.plist")) {
      const plist = fs.readFileSync(path.join(ROOT, app, "Info.plist"), "utf8")
      if (!plist.includes("<key>NSHumanReadableCopyright</key>")) {
        fail("ocgnull.app/Contents/Info.plist missing NSHumanReadableCopyright")
      }
    }
    for (const rootNotice of ["LICENSE", "NOTICE", "THIRD_PARTY_LICENSES.txt"]) {
      requireOutput(app + "/Resources/" + rootNotice)
    }
    for (const notice of [
      "LICENSE",
      "NOTICE",
      "THIRD_PARTY_LICENSES.txt",
      "LICENSE-OPENTUI",
      "LICENSE-FFMPEG",
      "FFMPEG-SOURCE.md",
      "OpenMono-OFL.txt",
      "Inter-OFL.txt",
      "JetBrainsMono-OFL.txt",
      "nerd-fonts-notice.txt",
      "betteroffice-notice.txt",
      "apache-2.0.txt",
    ]) {
      requireOutput(app + "/Resources/licenses/" + notice)
    }
  }
  if (requireOutput(web + "/index.html")) {
    const html = fs.readFileSync(path.join(ROOT, web, "index.html"), "utf8")
    const references = [...html.matchAll(/<(?:script|link)\b[^>]*\b(?:src|href)=["']\/?(_assets\/[\w.-]+\.(?:css|js))["']/gi)]
    if (!/<script\b[^>]*src=["']\/?_assets\/[\w.-]+\.js["']/i.test(html) ||
        !/<link\b[^>]*rel=["']stylesheet["'][^>]*href=["']\/?_assets\/[\w.-]+\.css["']/i.test(html))
      fail("Missing web application script or stylesheet")
    for (const [, ref] of references) requireOutput(web + "/" + ref)
  }
  const targetDir = path.join(ROOT, cli, targetDirName)
  const targetPkgPath = path.join(targetDir, "package.json")
  if (!fs.existsSync(targetPkgPath)) {
    fail("Missing built CLI package.json: " + path.relative(ROOT, targetPkgPath))
  } else {
    const targetPkg = JSON.parse(fs.readFileSync(targetPkgPath, "utf8"))
    if (targetPkg.license !== "MIT AND LGPL-2.1-or-later") {
      fail("Built CLI package.json must declare license 'MIT AND LGPL-2.1-or-later' (found: " + targetPkg.license + ")")
    }
    if (targetPkg.private !== true) {
      fail("Built CLI package.json must declare private: true")
    }
  }
  for (const pattern of strip.requiredDistNotices ?? []) {
    const resolved = pattern.replace("packages/cli/dist/cli-*/", `${cli}/${targetDirName}/`)
    requireOutput(resolved)
  }
  pass("Built CLI, web, and macOS app distributions include all required license/font/FFmpeg notices")
}
const webFiles = walkFiles(path.join(ROOT, web))
const cliFiles = walkFiles(path.join(ROOT, cli))
for (const full of [...webFiles, ...cliFiles]) {
  const rel = path.relative(ROOT, full)
  const content = fs.readFileSync(full, "latin1")
  if (!domains.test(content)) continue
  const compiled = rel.startsWith(cli + "/") ? literals.compiled(content) : content
  const hit = domains.exec(compiled)
  if (hit) fail("Banned domain in distribution: " + rel + " (" + hit[0] + ")")
}
console.log("Checked " + webFiles.length + " web files and " + cliFiles.length + " CLI and app files.")
auditColors({
  root: ROOT,
  cssFiles: webFiles.filter((file) => file.endsWith(".css")),
  allowMissingDist: ALLOW_MISSING_DIST,
  fail, pass,
})

auditLocales({
  ts: createRequire(import.meta.url)("typescript"),
  files,
  read: (file) => fs.readFileSync(path.join(ROOT, file), "utf8"),
  fail, pass,
})

const i18nLocaleFiles = fs.existsSync(path.join(ROOT, "packages/app/src/runtime/i18n"))
  ? fs
      .readdirSync(path.join(ROOT, "packages/app/src/runtime/i18n"))
      .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts") && name !== "machine.ts")
      .map((name) => `packages/app/src/runtime/i18n/${name}`)
  : []

const providerPluginFiles = fs.existsSync(path.join(ROOT, "packages/core/src/plugin/provider"))
  ? fs
      .readdirSync(path.join(ROOT, "packages/core/src/plugin/provider"))
      .filter(
        (name) =>
          name.endsWith(".ts") &&
          !name.endsWith(".test.ts") &&
          !["opencode.ts", "opencode-artifacts.ts", "opencode-watches.ts", "attribution.ts"].includes(name),
      )
      .map((name) => `packages/core/src/plugin/provider/${name}`)
  : []

const systemPromptFiles = files.filter(
  (rel) =>
    (rel.startsWith("packages/core/src/plugin/system-prompt/") ||
      rel.startsWith("packages/core/src/plugin/skill/")) &&
    /\.(?:md|txt)$/.test(rel),
)

const userFacingTargets = [
  ...new Set([
    "macos/main.m",
    "packages/core/src/session/runner/prompt/system.txt",
    ...systemPromptFiles,
    "packages/server/src/routes.ts",
    "packages/server/src/handlers/artifact.ts",
    "packages/cli/src/services/web-ui.ts",
    "packages/cli/src/services/update-preflight.tsx",
    "packages/cli/src/services/server-connection.ts",
    "packages/cli/src/services/standalone.ts",
    "packages/cli/src/commands/handlers/default.ts",
    "packages/cli/src/commands/handlers/stats.ts",
    "packages/cli/src/commands/handlers/machine/common.ts",
    "packages/cli/src/commands/commands.ts",
    "packages/app/src/session/route.tsx",
    "packages/app/src/servers/connect/screen.tsx",
    "packages/app/src/servers/connect/dialog.tsx",
    "packages/tui/src/component/terminal-pane.tsx",
    "packages/tui/src/util/presentation.ts",
    "packages/tui/src/feature-plugins/system/stats.tsx",
    "packages/tui/src/feature-plugins/sidebar/footer.tsx",
    "packages/tui/src/component/dialog-update.tsx",
    "packages/tui/src/component/dialog-go-upsell.tsx",
    "packages/tui/src/component/usage.tsx",
    "packages/tui/src/util/error-details.ts",
    "packages/tui/src/util/tool-display.ts",
    "packages/core/src/oauth/page.ts",
    "packages/core/src/artifact.ts",
    "packages/core/src/session/to-session-error.ts",
    "packages/core/src/codemode/tool.ts",
    "packages/core/src/generate.ts",
    "packages/core/src/config.ts",
    "packages/core/src/plugin/provider/claude-agent/language-model/claude-agent-error.ts",
    "packages/session-ui/src/tools/mcp-app.ts",
    "packages/session-ui/src/tools/context-group-label.ts",
    "packages/ui/src/theme/desktop-theme.schema.json",
    "packages/app/src/settings/about/about.tsx",
    "packages/app/index.html",
    ...providerPluginFiles,
    ...i18nLocaleFiles,
  ]),
]
const upstreamBrandHits = []
for (const rel of userFacingTargets) {
  const full = path.join(ROOT, rel)
  if (!fs.existsSync(full)) {
    fail("Missing user-facing source " + rel)
    continue
  }
  const text = fs.readFileSync(full, "utf-8")
  if (rel.endsWith(".md") || rel.endsWith(".txt")) {
    if (/\bOpenCode\b/.test(text) || /https?:\/\/opencode\.ai/i.test(text)) {
      upstreamBrandHits.push(rel)
    }
  } else {
    if (
      /["'`][^"'`\n]*(?:OpenCode|OPENCODE_PASSWORD|OPENCODE_PRINT_LOGS|OPENCODE_CONFIG_CONTENT|https?:\/\/opencode\.ai|https?:\/\/github\.com\/anomalyco\/opencode)[^"'`\n]*["'`]/.test(
        text,
      )
    ) {
      upstreamBrandHits.push(rel)
    }
    if (
      rel.startsWith("packages/core/src/plugin/provider/") &&
      /(?:originator|client_name|agent_name_hint)\s*[:=]\s*["'`]opencode["'`]/i.test(text)
    ) {
      upstreamBrandHits.push(rel)
    }
  }
}
if (upstreamBrandHits.length > 0) {
  fail(`Upstream user-facing brand/wire/env leaks in: ${[...new Set(upstreamBrandHits)].join(", ")}`)
} else {
  pass(`0 upstream user-facing brand/wire/env leaks across ${userFacingTargets.length} core and provider surfaces`)
}

for (const line of checks) console.log(line)
if (failures.length > 0) {
  for (const line of failures) console.error(line)
  process.exit(1)
}
console.log(ALLOW_MISSING_DIST ? "Source-only audit passed (build requirements skipped)." : "Source and build audit passed.")
