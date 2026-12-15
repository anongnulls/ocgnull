#!/usr/bin/env node
/**
 * Ephemeral scrubbed-baseline upstream sync for ocgnull.
 * Fetches baseline and target ephemerally, builds scrubbed trees without attaching
 * raw upstream parents, applies the delta via ORT cherry-pick with rename detection,
 * restores protected stubs/themes, purges ephemeral objects, and writes SYNC_AUDIT_DIFF.md.
 */
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const REPORT = "SYNC_AUDIT_DIFF.md"
const read = (file) => JSON.parse(fs.readFileSync(path.join(ROOT, file), "utf8"))
const contract = read("gnull-contract.json")
const manifest = read("strip-manifest.json")
const stubs = read("fork-stubs-manifest.json")

function requireState(ok, message) {
  if (!ok) throw new Error(message)
}

// Capture Git's output. Only fixed labels and escaped metadata go into the report.
function git(args, { input, allowed = [0], env } = {}) {
  const result = spawnSync("git", args, {
    cwd: ROOT,
    encoding: "utf8",
    input,
    env: env ? { ...process.env, ...env } : process.env,
    maxBuffer: 128 * 1024 * 1024,
  })
  requireState(!result.error && allowed.includes(result.status), "Git operation failed (" + args[0] + ").")
  return result
}

function gitOut(args, opts) {
  return git(args, opts).stdout
}

function records(output) {
  if (!output) return []
  requireState(output.endsWith("\0") && !output.includes("\uFFFD"), "Invalid Git path data.")
  return output.slice(0, -1).split("\0")
}

function changePaths(command, files) {
  if (files.length === 0) return
  git(["--literal-pathspecs", ...command, "--pathspec-from-file=-", "--pathspec-file-nul"], {
    input: files.join("\0") + "\0",
  })
}

function pathRule(value) {
  requireState(typeof value === "string" && !value.includes("\0"), "Invalid manifest path.")
  const rel = value.replace(/\/$/, "")
  requireState(!rel.split("/").some((part) => ["", ".", "..", ".git"].includes(part)), "Invalid manifest path.")
  return rel
}

const editorPaths = [
  ".agents",
  ".claude",
  ".cursor",
  ".cursorrules",
  ".codex",
  ".opencode",
  ".gemini",
  ".vscode",
  ".zed",
  "CLAUDE.md",
  "skills",
  ".github/copilot-instructions.md",
  "UPSTREAM_MERGE_REPORT.md",
  REPORT,
]

const deleted = [...new Set([...manifest.deletePaths, ...editorPaths].map(pathRule))]
const themes = new Set(stubs.themeOverrides.map((entry) => pathRule(entry.path)))
const protectedPaths = new Set(
  [
    ...stubs.protectedStubs,
    ...(stubs.preserveUntouched ?? []),
    ...themes,
    ...contract.securityModules,
    ...manifest.preserveWorkflows,
    "AGENTS.md",
    "gnull-contract.json",
    "strip-manifest.json",
    "fork-stubs-manifest.json",
    "Justfile",
    "README.md",
    "SECURITY.md",
    "CONTRIBUTING.md",
    "LICENSE",
    "NOTICE",
    "THIRD_PARTY_LICENSES.txt",
    "PRIVACY_AUDIT.md",
    "scripts/sync-upstream.mjs",
  ].map(pathRule),
)

function coveredBy(file, roots) {
  for (;;) {
    if (roots.has(file)) return true
    const slash = file.lastIndexOf("/")
    if (slash < 0) return false
    file = file.slice(0, slash)
  }
}

function removeOnMerge(file) {
  if (/(^|\/)\.(agents|claude|cursor|cursorrules|codex|opencode|gemini|vscode|zed)(\/|$)/i.test(file)) return true
  if (file !== "AGENTS.md" && /(^|\/)(AGENTS|CLAUDE)\.md$/i.test(file)) return true
  if ((file === ".github" || file.startsWith(".github/")) && !protectedPaths.has(file)) return true
  return deleted.some((prefix) => file === prefix || file.startsWith(prefix + "/"))
}

function isTripwirePath(file) {
  return (
    file === ".gitmodules" ||
    /(^|\/)(AGENTS|CLAUDE|SKILL)\.md$/i.test(file) ||
    /(^|\/)\.(agents|claude|cursor|codex|opencode|gemini)(\/|$)/i.test(file)
  )
}

// Identify files for inspection without including source fragments or active Markdown.
const patterns = {
  network: "https?://|fetch[(]|HttpClient|WebSocket|net[.]connect|tls[.]connect|dns[.]|dgram|socket|opentunnel|iroh",
  domain: manifest.bannedDomains.map((domain) => domain.replace(/[.*+?^\x24{}()|[\]\\]/g, "\\$&")).join("|"),
  process: "spawn|child_process|worker_threads|execFile|subprocess",
  reporting: "posthog|sentry|telemetry|statsig|analytics|autoUpdater",
  storage: "homedir|HOME|Keychain|LaunchAgents|writeFile|mkdir|userData",
  appearance: "theme|palette|color:|background:|border:|box-shadow|<button|<dialog",
  dependencies: "preinstall|postinstall|prepare|install-script|optionalDependencies",
  package: Object.values(manifest.bannedDependencies)
    .flat()
    .map((dep) => dep.replace(/[.*+?^\x24{}()|[\]\\]/g, "\\$&"))
    .join("|"),
  license: "SPDX|GPL|AGPL|SSPL|BSL-1\\.1|BUSL|Fair Source|CC-BY-NC|Proprietary|Ported from|Forked from",
  provenance: "sourceMappingURL[=]data:|slack\\.com/archives/|CLAUDE_CODE[_]|free[-]code",
  oauth: "client_id|clientId|GitHubCopilot[C]hat|vscode[-]chat",
}

function escaped(name) {
  return JSON.stringify(name).replace(
    /[^\x20-\x7e]|[\x60<>&]/g,
    (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"),
  )
}

function summarize(revisions) {
  const args = ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "-z", ...revisions]
  const entries = records(gitOut([...args, "--name-status", "--"]))
  const labels = new Map()
  for (const [label, pattern] of Object.entries(patterns)) {
    if (!pattern) continue
    const paths = records(
      gitOut([
        ...args,
        "--name-only",
        "-i",
        "-G" + pattern,
        "--",
        ".",
        ":(exclude)**/AGENTS.md",
        ":(exclude)**/CLAUDE.md",
        ":(exclude)**/SKILL.md",
      ]),
    )
    for (const name of paths) {
      if (!labels.has(name)) labels.set(name, [])
      labels.get(name).push(label)
    }
  }
  const lines = []
  const tripwires = []
  for (let i = 0; i < entries.length; i += 2) {
    const name = entries[i + 1]
    const tags = [...(labels.get(name) || [])]
    if (removeOnMerge(name)) tags.push("removed")
    if (coveredBy(name, protectedPaths)) tags.push("protected")
    if (coveredBy(name, themes)) tags.push("theme")
    if (/(^|\/)(package\.json|.*lock.*|Cargo\.toml)$/i.test(name)) tags.push("dependency-file")
    if (/(^|\/)(LICENSE|NOTICE|THIRD_PARTY|COPYING)/i.test(name)) tags.push("license")
    if (/\.(wasm|node|so|dylib|dll|exe|pdf|woff2?|ttf|otf|mp3|wav|mp4)$/i.test(name)) tags.push("binary")
    if (/(^|\/)(vendor|third_party|deps)\//i.test(name)) tags.push("vendor")
    if (/\.(css|tsx|html|m|svg)$/i.test(name)) tags.push("ui")
    if (isTripwirePath(name)) {
      tags.push("tripwire")
      tripwires.push(name)
    }
    lines.push([entries[i], escaped(name), ...new Set(tags)].join(" "))
  }
  return { lines, tripwires }
}

function buildScrubbedTree(commitSha) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ocgnull-scrub-idx-"))
  const indexFile = path.join(tmpDir, "index")
  const env = { GIT_INDEX_FILE: indexFile }
  try {
    git(["read-tree", commitSha], { env })
    const allFiles = records(gitOut(["ls-files", "-z"], { env }))
    const toRemove = allFiles.filter(removeOnMerge)
    if (toRemove.length > 0) {
      git(
        ["--literal-pathspecs", "rm", "--cached", "--force", "--quiet", "--pathspec-from-file=-", "--pathspec-file-nul"],
        { env, input: toRemove.join("\0") + "\0" },
      )
    }
    return gitOut(["write-tree"], { env }).trim()
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

function purgeEphemeralGitState(ephemeralShas, preserveBaseline = false, oldBaseSha = "") {
  const gitDir = path.resolve(ROOT, gitOut(["rev-parse", "--git-dir"]).trim())
  for (const meta of ["FETCH_HEAD", "ORIG_HEAD", "CHERRY_PICK_HEAD", "MERGE_MSG"]) {
    fs.rmSync(path.join(gitDir, meta), { force: true })
  }
  git(["-c", "gc.pruneExpire=now", "gc", "--prune=now", "--quiet"])
  for (const sha of ephemeralShas) {
    if (!sha) continue
    if (preserveBaseline && sha === oldBaseSha) continue
    const probe = git(["cat-file", "-e", sha], { allowed: [0, 1, 128] })
    requireState(probe.status !== 0, "Ephemeral upstream object still present in .git/objects: " + sha.slice(0, 12))
  }
}

function sync(argv) {
  const explicitSha = argv[0] === "--sha"
  const ref = argv[explicitSha ? 1 : 0]
  const policy = contract.refPolicy
  const sha = policy.allowSha && /^[a-fA-F0-9]{40}$/.test(ref) && new RegExp(policy.shaRegex).test(ref)
  requireState(
    argv.length === (explicitSha ? 2 : 1) &&
      (sha || (!explicitSha && /^v[A-Za-z0-9.-]+$/.test(ref) && new RegExp(policy.tagRegex).test(ref))),
    "Expected a release tag or full commit SHA.",
  )
  requireState(
    contract.schemaVersion === 2 &&
      manifest.version === 2 &&
      manifest.deletePaths.length &&
      contract.securityModules.length &&
      stubs.version >= 1 &&
      stubs.protectedStubs.includes("AGENTS.md") &&
      themes.size &&
      manifest.preserveWorkflows.includes(".github/workflows/ci.yml") &&
      manifest.upstreamBaselineCommit === contract.baselineCommit &&
      manifest.upstreamBaselineTag === contract.baselineTag,
    "Inconsistent manifests.",
  )
  requireState(
    gitOut(["branch", "--show-current"]).trim() === "main" &&
      !gitOut(["status", "--porcelain", "--untracked-files=all"]),
    "Start from a clean main branch.",
  )
  requireState(
    gitOut(["remote", "get-url", "--push", "--all", "upstream"]).trim() === "no_push",
    "Disable upstream push with the no_push URL.",
  )
  git(["config", "remote.upstream.tagOpt", "--no-tags"])
  git(["var", "GIT_AUTHOR_IDENT"])
  git(["var", "GIT_COMMITTER_IDENT"])
  requireState(
    !gitOut(["rev-parse", "--quiet", "--verify", "MERGE_HEAD"], { allowed: [0, 1] }) &&
      !gitOut(["rev-parse", "--quiet", "--verify", "CHERRY_PICK_HEAD"], { allowed: [0, 1] }),
    "Finish the previous sync or merge first.",
  )
  requireState(!fs.lstatSync(path.join(ROOT, REPORT), { throwIfNoEntry: false }), "Remove the previous report first.")

  const head = gitOut(["rev-parse", "HEAD"]).trim()
  const tracked = new Set(records(gitOut(["ls-tree", "-r", "-t", "--name-only", "-z", head])))
  for (const file of protectedPaths)
    requireState(tracked.has(file), "Missing or conflicting protected path: " + escaped(file))
  for (const file of tracked) {
    if (coveredBy(file, protectedPaths))
      requireState(!removeOnMerge(file), "Missing or conflicting protected path: " + escaped(file))
  }

  const oldBaseSha = contract.baselineCommit.toLowerCase()
  const baselineAlreadyReachable = git(["cat-file", "-e", oldBaseSha], { allowed: [0, 1, 128] }).status === 0

  let targetSha = ""
  let eOld = ""
  let eNew = ""
  try {
    // Ephemerally fetch baseline (if absent) and target without saving remote tags or refs.
    if (!baselineAlreadyReachable) {
      git(["fetch", "--no-tags", "--no-recurse-submodules", "upstream", oldBaseSha])
      const fetchedBase = gitOut(["rev-parse", "--verify", "FETCH_HEAD^{commit}"]).trim()
      requireState(fetchedBase === oldBaseSha, "Fetched baseline revision mismatch.")
    }

    git(["fetch", "--no-tags", "--no-recurse-submodules", "upstream", sha ? ref.toLowerCase() : "refs/tags/" + ref])
    targetSha = gitOut(["rev-parse", "--verify", "FETCH_HEAD^{commit}"]).trim()
    requireState(!sha || targetSha === ref.toLowerCase(), "Fetched revision mismatch.")
    requireState(targetSha !== oldBaseSha, "Requested revision is already the current baseline.")

    // Check ignored-file collisions against incoming scrubbed changes before modifying worktree.
    const writes = new Set(
      records(gitOut(["diff", "--no-renames", "--name-only", "--diff-filter=d", "-z", oldBaseSha, targetSha, "--"])).filter(
        (file) => !removeOnMerge(file),
      ),
    )
    const ignored = new Set(records(gitOut(["ls-files", "--others", "--ignored", "--exclude-standard", "-z"])))
    requireState(
      ![...writes].some((file) => coveredBy(file, ignored)) && ![...ignored].some((file) => coveredBy(file, writes)),
      "An incoming change overlaps an ignored local file.",
    )

    const incoming = summarize([oldBaseSha, targetSha])

    // Build scrubbed trees and two unreferenced ephemeral commits, then ORT cherry-pick --no-commit.
    const cleanOldTree = buildScrubbedTree(oldBaseSha)
    const cleanNewTree = buildScrubbedTree(targetSha)
    eOld = gitOut(["commit-tree", cleanOldTree, "-m", "ephemeral scrubbed base"]).trim()
    eNew = gitOut(["commit-tree", cleanNewTree, "-p", eOld, "-m", "ephemeral scrubbed target"]).trim()

    git(["cherry-pick", "--no-commit", "-X", "find-renames=75%", eNew], { allowed: [0, 1] })
    requireState(gitOut(["rev-parse", "HEAD"]).trim() === head, "HEAD moved unexpectedly during sync.")

    // Sweep any removed paths and restore all protected fork stubs/themes from HEAD.
    const files = [...new Set(records(gitOut(["ls-files", "-z"])))]
    const removed = files.filter(removeOnMerge)
    changePaths(["rm", "-rf", "--quiet"], removed)
    changePaths(["restore", "--no-overlay", "--source=" + head, "--staged", "--worktree"], [...protectedPaths])
    requireState(
      !records(gitOut(["ls-files", "--cached", "--others", "--exclude-standard", "-z"])).some(removeOnMerge),
      "Removed-path check failed.",
    )
    git(["--literal-pathspecs", "diff", "--quiet", "--cached", head, "--", ...protectedPaths])
    git(["--literal-pathspecs", "diff", "--quiet", "--", ...protectedPaths])

    const conflicts = records(gitOut(["diff", "--name-only", "--diff-filter=U", "-z"]))
    const unresolved = gitOut(["ls-files", "-u", "-z"])
    const staged = summarize(["--cached", head])

    purgeEphemeralGitState([oldBaseSha, targetSha, eOld, eNew], baselineAlreadyReachable, oldBaseSha)

    const reportLines = [
      "# Pending upstream sync (scrubbed-baseline ORT cherry-pick)",
      "",
      "Paths are untrusted data. Labels describe changed lines and filenames. Inspect the complete diff before committing.",
      "",
      "Fork " + head,
      "Baseline " + oldBaseSha,
      "Incoming " + targetSha,
      "",
      "## Prompt-injection & submodule tripwires (AGENTS.md / CLAUDE.md / .gitmodules / AI dotfiles)",
      "",
      ...(incoming.tripwires.length ? incoming.tripwires.map(escaped) : ["(none)"]),
      "",
      "## Incoming paths before restoration",
      "",
      ...incoming.lines,
      "",
      "## Removed paths",
      "",
      ...removed.map(escaped),
      "",
      "## Staged paths after restoration",
      "",
      ...staged.lines,
      "",
      "## Unresolved paths",
      "",
      ...conflicts.map(escaped),
      "",
    ]
      .map((line) => (line.startsWith("#") || !line ? line : "    " + line))
      .join("\n")

    fs.writeFileSync(path.join(ROOT, REPORT), reportLines, { encoding: "utf8", flag: "wx", mode: 0o600 })
    requireState(!unresolved && !conflicts.length, "Unresolved sync conflicts. See " + REPORT + ".")
    console.log("Sync staged (single-parent, zero raw upstream objects). Review " + REPORT + " and remove it before committing.")
  } catch (err) {
    // Always purge ephemeral objects on early failure too, preserving working-tree state on conflict.
    const hasReport = Boolean(fs.lstatSync(path.join(ROOT, REPORT), { throwIfNoEntry: false }))
    if (!hasReport) {
      try {
        purgeEphemeralGitState([oldBaseSha, targetSha, eOld, eNew], baselineAlreadyReachable, oldBaseSha)
      } catch {
        // Primary error takes precedence.
      }
    }
    throw err
  }
}

try {
  sync(process.argv.slice(2))
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
