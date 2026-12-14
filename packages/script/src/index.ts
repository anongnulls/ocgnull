import semver from "semver"
import path from "path"

const rootPkgPath = path.resolve(import.meta.dir, "../../../package.json")
const rootPkg = await Bun.file(rootPkgPath).json()
const expectedBunVersion = rootPkg.packageManager?.split("@")[1]

if (!expectedBunVersion) {
  throw new Error("packageManager field not found in root package.json")
}

// relax version requirement
const expectedBunVersionRange = `^${expectedBunVersion}`

if (!semver.satisfies(process.versions.bun, expectedBunVersionRange)) {
  throw new Error(`This script requires bun@${expectedBunVersionRange}, but you are using bun@${process.versions.bun}`)
}

const env = {
  OPENCODE_CHANNEL: process.env["OCGNULL_CHANNEL"] ?? process.env["OPENCODE_CHANNEL"],
  OPENCODE_VERSION: process.env["OCGNULL_VERSION"] ?? process.env["OPENCODE_VERSION"],
}
const CHANNEL = env.OPENCODE_CHANNEL ?? "local"
const IS_PREVIEW = CHANNEL !== "latest"
const VERSION = env.OPENCODE_VERSION ?? `${rootPkg.version}-ocgnull`
const team: string[] = []

export const Script = {
  get channel() {
    return CHANNEL
  },
  get version() {
    return VERSION
  },
  get preview() {
    return IS_PREVIEW
  },
  get team() {
    return team
  },
}
console.log(`ocgnull script`, JSON.stringify(Script, null, 2))
