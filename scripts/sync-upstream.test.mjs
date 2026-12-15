import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

const ci = ".github/workflows/ci.yml"
const report = "SYNC_AUDIT_DIFF.md"
const script = "scripts/sync-upstream.mjs"

function fixture(t, { conflict = false, directory, collision = false, rename = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "merge-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const remote = path.join(root, "remote")
  const local = path.join(root, "local")
  const env = {
    PATH: process.env.PATH,
    HOME: root,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ALLOW_PROTOCOL: "file",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.invalid",
  }
  function git(cwd, ...args) {
    return execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()
  }
  function write(cwd, file, value) {
    const target = path.join(cwd, file)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, typeof value === "string" ? value : JSON.stringify(value))
  }
  function commit(cwd) {
    git(cwd, "add", ".")
    git(cwd, "commit", "-qm", "update")
    return git(cwd, "rev-parse", "HEAD")
  }

  // Upstream remote with baseline + toxic file
  git(root, "init", "-q", "-b", "main", remote)
  git(remote, "config", "uploadpack.allowReachableSHA1InWant", "true")
  for (const name of [ci, "style.css", "shared.txt", "obsolete/file.txt"]) write(remote, name, "original")
  if (rename) {
    write(remote, "src/old-name.txt", "line1\nline2\nline3\nline4\nline5\nline6\nline7\nline8\nline9\nline10\n")
  }
  if (directory) {
    write(remote, "lib/nested/changed.txt", "original")
    write(remote, "lib/nested/retained.txt", "original")
  }
  const baseline = commit(remote)

  // Local scrubbed-baseline fork with ZERO shared ancestry with upstream!
  git(root, "init", "-q", "-b", "main", local)
  git(local, "remote", "add", "upstream", remote)
  git(local, "remote", "set-url", "--push", "upstream", "no_push")
  write(local, script, fs.readFileSync(new URL("./sync-upstream.mjs", import.meta.url), "utf8"))
  for (const name of [
    ci,
    "AGENTS.md",
    "README.md",
    "SECURITY.md",
    "CONTRIBUTING.md",
    "LICENSE",
    "NOTICE",
    "THIRD_PARTY_LICENSES.txt",
    "Justfile",
    "PRIVACY_AUDIT.md",
    "style.css",
    "shared.txt",
  ]) {
    write(local, name, "local")
  }
  if (rename) {
    write(local, "src/old-name.txt", "line1\nline2-fork-edit\nline3\nline4\nline5\nline6\nline7\nline8\nline9\nline10\n")
  }
  if (directory === "obsolete") {
    write(local, "obsolete/file.txt", "local")
  }
  if (directory) {
    write(local, "lib/nested/changed.txt", "local")
    write(local, "lib/nested/retained.txt", "original")
    if (directory === "nested") write(local, "nested/AGENTS.md", "")
    write(local, ".gitignore", "*.cache\n")
  }
  const refPolicy = { allowSha: true, tagRegex: "^v[0-9]+[.][0-9]+[.][0-9]+$", shaRegex: "^[0-9a-fA-F]{40}$" }
  write(local, "gnull-contract.json", {
    schemaVersion: 2,
    baselineCommit: baseline,
    baselineTag: "v1.0.0",
    historyMode: "scrubbed-baseline",
    refPolicy,
    securityModules: [script],
  })
  write(local, "strip-manifest.json", {
    version: 2,
    upstreamBaselineCommit: baseline,
    upstreamBaselineTag: "v1.0.0",
    historyMode: "scrubbed-baseline",
    deletePaths: ["obsolete"],
    preserveWorkflows: [ci],
    bannedDomains: ["example.invalid"],
    bannedDependencies: { js: ["example-package"] },
  })
  write(local, "fork-stubs-manifest.json", {
    version: 1,
    protectedStubs: directory ? ["AGENTS.md", directory] : ["AGENTS.md"],
    themeOverrides: [{ path: "style.css" }],
  })
  const head = commit(local)
  git(local, "tag", "v2.0.0", head)

  // New upstream commit touching protected files, deleted paths, tripwires, and regular files
  for (const name of [
    ci,
    "style.css",
    "obsolete/file.txt",
    ".vscode/extensions.json",
    ".github/workflows/new.yml",
    "nested/AGENTS.md",
    "nested/.vscode/settings.json",
    ".gitmodules",
    "nested/.gitmodules",
    "UPSTREAM_MERGE_REPORT.md",
  ]) {
    write(remote, name, "")
  }
  write(remote, "new.js", "fetch('sample-action')")
  write(remote, "notes<1>.txt", "notes")
  if (conflict) write(remote, "shared.txt", "remote")
  if (rename) {
    fs.unlinkSync(path.join(remote, "src/old-name.txt"))
    write(remote, "src/new-name.txt", "line1\nline2\nline3\nline4\nline5\nline6\nline7\nline8\nline9\nline10\nline11-upstream\n")
  }
  if (directory) {
    write(remote, "lib/nested/changed.txt", "incoming")
    fs.unlinkSync(path.join(remote, "lib/nested/retained.txt"))
    write(remote, "lib/nested/new.txt", "incoming")
    write(remote, "lib-extra/new.txt", "incoming")
    write(local, "lib/nested/local.cache", "ignored")
    if (collision) write(remote, "lib/nested/local.cache", "incoming")
  }
  git(remote, "add", ".")
  git(remote, "update-index", "--add", "--cacheinfo", "160000," + baseline + ",submodule")
  git(remote, "commit", "-qm", "update")
  const target = git(remote, "rev-parse", "HEAD")
  git(remote, "tag", "v2.0.0", target)
  return {
    run: (...args) => spawnSync(process.execPath, [script, ...args], { cwd: local, env, encoding: "utf8" }),
    git: (...args) => git(local, ...args),
    gitStatus: (...args) =>
      spawnSync("git", args, { cwd: local, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).status,
    read: (name) => fs.readFileSync(path.join(local, name), "utf8"),
    exists: (name) => fs.existsSync(path.join(local, name)),
    baseline,
    head,
    target,
  }
}

test("scrubbed-baseline tag sync applies ORT delta, restores stubs, and purges raw upstream objects", (t) => {
  const f = fixture(t)
  const r = f.run("v2.0.0")
  assert.equal(r.status, 0, r.stderr)
  assert.equal(f.git("rev-parse", "HEAD"), f.head)
  assert.equal(f.git("rev-parse", "v2.0.0"), f.head)
  // No MERGE_HEAD or CHERRY_PICK_HEAD left behind (strictly single-parent linear history)
  assert.equal(f.exists(".git/MERGE_HEAD"), false)
  assert.equal(f.exists(".git/CHERRY_PICK_HEAD"), false)
  assert.equal(f.exists(".git/FETCH_HEAD"), false)
  // Both raw upstream commits are completely purged from .git/objects
  assert.notEqual(f.gitStatus("cat-file", "-e", f.baseline), 0)
  assert.notEqual(f.gitStatus("cat-file", "-e", f.target), 0)
  assert.equal(f.git("config", "remote.upstream.tagOpt"), "--no-tags")
  assert.equal(f.git("ls-files", "-u"), "")
  assert.equal(f.git("diff", "--cached", "--name-only"), "new.js\nnotes<1>.txt")
  for (const name of [ci, "style.css", "AGENTS.md"]) assert.equal(f.read(name), "local")
  assert.equal(f.exists("obsolete/file.txt"), false)
  const output = f.read(report)
  assert.match(output, /style\.css.*theme/)
  assert.match(output, /new\.js.*network/)
  assert.match(output, /nested\/AGENTS\.md.*tripwire/)
  assert.ok(output.includes(ci))
  assert.match(output, /nested\/\.gitmodules.*tripwire/)
  assert.equal(f.exists("submodule"), false)
  assert.equal(f.exists("nested/.gitmodules"), false)
  assert.ok(!output.includes("sample-action") && !output.includes("<1>"))
})

test("sync preserves recovery objects and previous refs even after a failed fetch", (t) => {
  const f = fixture(t)
  const orphan = f.git("commit-tree", f.git("rev-parse", "HEAD^{tree}"), "-m", "prior local work")
  f.git("update-ref", "ORIG_HEAD", f.head)
  for (const [tag, status] of [["v1.0.2", 1], ["v2.0.0", 0]]) {
    const r = f.run(tag)
    assert.equal(r.status, status, r.stderr)
    assert.equal(f.git("rev-parse", "ORIG_HEAD"), f.head)
    assert.equal(f.gitStatus("cat-file", "-e", orphan), 0)
  }
})

test("ORT rename detection preserves fork edits across upstream file renames", (t) => {
  const f = fixture(t, { rename: true })
  const r = f.run("--sha", f.target)
  assert.equal(r.status, 0, r.stderr)
  assert.equal(f.exists("src/old-name.txt"), false)
  assert.equal(f.read("src/new-name.txt"), "line1\nline2-fork-edit\nline3\nline4\nline5\nline6\nline7\nline8\nline9\nline10\nline11-upstream\n")
  assert.notEqual(f.gitStatus("cat-file", "-e", f.target), 0)
})

test("a protected directory restores tracked files without disturbing siblings or ignored files", (t) => {
  const f = fixture(t, { directory: "lib" })
  const r = f.run("--sha", f.target)
  assert.equal(r.status, 0, r.stderr)
  assert.equal(f.git("diff", "--name-only", "HEAD", "--", "lib"), "")
  assert.equal(f.git("diff", "--cached", "--name-only", "HEAD", "--", "lib"), "")
  assert.equal(f.read("lib/nested/changed.txt"), "local")
  assert.equal(f.read("lib/nested/retained.txt"), "original")
  assert.equal(f.exists("lib/nested/new.txt"), false)
  assert.equal(f.read("lib-extra/new.txt"), "incoming")
  assert.equal(f.read("lib/nested/local.cache"), "ignored")
  assert.match(f.read(report), /lib\/nested\/new\.txt".*protected/)
})

test("an incoming addition cannot overwrite an ignored file", (t) => {
  const f = fixture(t, { directory: "lib", collision: true })
  const r = f.run("--sha", f.target)
  assert.equal(r.status, 1)
  assert.match(r.stderr, /ignored local file/)
  assert.equal(f.read("lib/nested/local.cache"), "ignored")
  assert.equal(f.exists(".git/MERGE_HEAD"), false)
  assert.notEqual(f.gitStatus("cat-file", "-e", f.target), 0)
})

test("missing and excluded directories stop before fetch", (t) => {
  for (const directory of ["li", "obsolete", "nested"]) {
    const f = fixture(t, { directory })
    const r = f.run("--sha", f.target)
    assert.equal(r.status, 1)
    assert.match(r.stderr, /Missing or conflicting protected path/)
    assert.equal(f.exists(".git/FETCH_HEAD"), false)
  }
})

test("manual conflicts return failure with a report and zero raw upstream objects", (t) => {
  const f = fixture(t, { conflict: true })
  const r = f.run("--sha", f.target)
  assert.equal(r.status, 1)
  assert.equal(f.exists(".git/MERGE_HEAD"), false)
  assert.equal(f.exists(".git/CHERRY_PICK_HEAD"), false)
  assert.notEqual(f.gitStatus("cat-file", "-e", f.target), 0)
  assert.equal(f.git("diff", "--name-only", "--diff-filter=U"), "shared.txt")
  assert.equal(f.read(ci), "local")
  assert.equal(f.git("show", ":1:shared.txt"), "original")
  assert.equal(f.git("show", ":3:shared.txt"), "remote")
  assert.match(f.read(report), /Unresolved paths[\s\S]*shared\.txt/)
})

test("invalid inputs, missing tags and baseline commit stop without changing the checkout", (t) => {
  const f = fixture(t)
  for (const args of [
    [],
    ["main"],
    ["v2.0.0", "extra"],
    ["--sha", "v2.0.0"],
    ["v1.0.2"],
    ["--sha", f.baseline],
  ]) {
    assert.notEqual(f.run(...args).status, 0)
    assert.equal(f.git("status", "--porcelain"), "")
    assert.equal(f.git("rev-parse", "HEAD"), f.head)
  }
})
