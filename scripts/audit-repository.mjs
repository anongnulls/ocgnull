// Read and validate repository data without loading any workflow or project code.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const verbs = {
  install: "install",
  build: "build",
  auditPrivacy: "audit-privacy",
  testEgress: "test-egress",
  syncUpstream: "sync-upstream",
  check: "check",
};
const project = "ocgnull";
const upstream = "anomalyco/opencode";
const tagPattern = String.raw`^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$`;
const excluded = [
  ".agents", ".claude", ".cursor", ".cursorrules", ".codex", ".opencode", ".gemini",
  ".vscode", ".zed", "CLAUDE.md", ".github/copilot-instructions.md",
];
const forbiddenMetaSchemas = new Set([
  "https://json-schema.org/draft/2020-12/schema",
  "http://json-schema.org/draft/2020-12/schema",
  "https://json-schema.org/draft-07/schema#",
  "http://json-schema.org/draft-07/schema#",
]);
const requiredProtectedRootDocs = [
  "AGENTS.md",
  "README.md",
  "SECURITY.md",
  "CONTRIBUTING.md",
  "LICENSE",
  "NOTICE",
  "THIRD_PARTY_LICENSES.txt",
];
const forbiddenSourceOnlyLicRe =
  /(?:\b(?:AGPL(?:v?[1-3])?|SSPL|BUSL|BSL(?![- ]1\.0\b)|FSL|FAIR\s+SOURCE|ELASTIC-2|ELV2|POLYFORM|COMMONS[- ]CLAUSE|CC-BY-NC|NONE|NOASSERTION|UNKNOWN|UNLICENSED)\b|(?<!L)\bGPL(?:v?\d(?:\.\d)?(?:-only|-or-later|\+)?)?\b|GNU\s+(?:AFFERO\s+)?GENERAL\s+PUBLIC\s+LICENSE)/i;

function requireThat(ok, message) {
  if (!ok) throw new Error("Repository audit: " + message);
}

function text(value, field) {
  requireThat(typeof value === "string" && value.trim() !== "", "missing or empty " + field);
}

function record(value, field, keys) {
  requireThat(value !== null && typeof value === "object" && !Array.isArray(value), "invalid " + field);
  if (keys) {
    requireThat(Object.keys(value).every((key) => keys.includes(key)), "unexpected field in " + field);
  }
  if (Object.hasOwn(value, "$schema")) {
    text(value.$schema, field + ".$schema");
    requireThat(!forbiddenMetaSchemas.has(value.$schema), "invalid meta-schema URI in " + field + ".$schema");
  }
}

function strings(items, field, min = 1) {
  requireThat(Array.isArray(items) && items.length >= min, "missing or empty " + field);
  items.forEach((value) => text(value, field));
  requireThat(new Set(items).size === items.length, "duplicate entry in " + field);
}

export function localPath(value) {
  text(value, "path");
  const relative = value.replace(/\/$/, "");
  requireThat(
    !/[\\:\u0000-\u001f]/.test(relative) &&
      relative.split("/").every((part) => part && ![".", "..", ".git"].includes(part)),
    "invalid relative path",
  );
  return relative;
}

function sourcePath(value, directoryAllowed = false) {
  const relative = localPath(value);
  const absolute = path.join(root, relative);
  const info = fs.lstatSync(absolute, { throwIfNoEntry: false });
  requireThat(
    info && ((info.isFile() && info.size > 0) || (directoryAllowed && info.isDirectory())) &&
      fs.realpathSync(absolute) === absolute,
    "missing or linked source path " + relative,
  );
  return absolute;
}

function read(relative) {
  return fs.readFileSync(sourcePath(relative), "utf8");
}

export function validateMetadata(contract, strip, stubs) {
  record(contract, "contract", [
    "$schema", "schemaVersion", "name", "envPrefix", "upstreamRepo", "upstreamUrl",
    "baselineTag", "baselineCommit", "historyMode", "stack", "distributionPolicy", "tagFormat",
    "refPolicy", "securityModules", "commands",
  ]);
  requireThat(contract.schemaVersion === 2 && contract.name === project &&
    contract.envPrefix === project.toUpperCase() && contract.distributionPolicy === "source-only",
    "unexpected product identity, version or distribution policy");
  for (const key of ["stack", "baselineTag", "upstreamRepo", "upstreamUrl", "baselineCommit"]) {
    text(contract[key], key);
  }
  if (Object.hasOwn(contract, "historyMode")) {
    requireThat(["scrubbed-baseline", "upstream-ancestry"].includes(contract.historyMode), "invalid contract.historyMode");
  }
  requireThat(contract.upstreamRepo === upstream &&
    contract.upstreamUrl === "https://github.com/" + contract.upstreamRepo + ".git" &&
    /^[a-f0-9]{40}$/.test(contract.baselineCommit), "invalid upstream metadata");
  requireThat(contract.tagFormat === "v<upstream>-" + project + ".<n>", "unexpected tag format");
  record(contract.refPolicy, "refPolicy", ["tagRegex", "shaRegex", "allowSha"]);
  requireThat(contract.refPolicy.tagRegex === tagPattern &&
    contract.refPolicy.shaRegex === "^[0-9a-fA-F]{40}$" &&
    contract.refPolicy.allowSha === true, "invalid upstream ref policy");
  strings(contract.securityModules, "securityModules");
  record(contract.commands, "commands", Object.keys(verbs));
  for (const [key, verb] of Object.entries(verbs)) {
    const expected = "just " + verb + (key === "syncUpstream" ? " <ref>" : "");
    requireThat(contract.commands[key] === expected, "invalid command " + key);
  }

  record(strip, "strip manifest", [
    "$schema", "version", "upstreamRepo", "upstreamBaselineTag", "upstreamBaselineCommit",
    "historyMode", "description", "deletePaths", "deleteWorkflowGlobs", "preserveWorkflows",
    "bannedDependencies", "bannedDomains", "bannedPathPatterns", "pinnedBinaryDigests",
    "devOnlyLockfileAllowlist", "allowedWeakCopyleft", "allowedSourceOnlyExternalDeps",
    "allowedOAuthClientIds", "allowedVendorDirs", "requiredDistNotices", "vendoredOverrides",
    "overriddenNoopDependencies", "explicitNetworkActions", "overrides",
  ]);
  requireThat(strip.version === 2 && strip.upstreamRepo === contract.upstreamRepo &&
    strip.upstreamBaselineTag === contract.baselineTag &&
    strip.upstreamBaselineCommit === contract.baselineCommit, "inconsistent upstream baseline");
  if (Object.hasOwn(strip, "historyMode")) {
    requireThat(["scrubbed-baseline", "upstream-ancestry"].includes(strip.historyMode), "invalid strip.historyMode");
    if (Object.hasOwn(contract, "historyMode")) {
      requireThat(strip.historyMode === contract.historyMode, "inconsistent historyMode across manifests");
    }
  }
  text(strip.description, "strip description");
  for (const key of ["deletePaths", "bannedDomains", "deleteWorkflowGlobs", "preserveWorkflows"]) {
    strings(strip[key], key);
  }
  for (const optionalList of ["bannedPathPatterns", "devOnlyLockfileAllowlist", "allowedVendorDirs", "requiredDistNotices"]) {
    if (Object.hasOwn(strip, optionalList)) {
      strings(strip[optionalList], optionalList, 0);
    }
  }
  if (Object.hasOwn(strip, "pinnedBinaryDigests")) {
    record(strip.pinnedBinaryDigests, "pinnedBinaryDigests");
    for (const [relPath, digest] of Object.entries(strip.pinnedBinaryDigests)) {
      localPath(relPath);
      requireThat(typeof digest === "string" && /^[0-9a-f]{64}$/.test(digest), "invalid pinnedBinaryDigests sha256 for " + relPath);
    }
  }
  if (Object.hasOwn(strip, "allowedWeakCopyleft")) {
    requireThat(Array.isArray(strip.allowedWeakCopyleft), "invalid allowedWeakCopyleft");
    for (const entry of strip.allowedWeakCopyleft) {
      if (typeof entry === "string") {
        text(entry, "allowedWeakCopyleft");
      } else {
        record(entry, "allowedWeakCopyleft entry", ["package", "license", "scope", "reason"]);
        text(entry.package, "allowedWeakCopyleft.package");
        text(entry.license, "allowedWeakCopyleft.license");
        requireThat(["runtime", "optional", "asset"].includes(entry.scope), "invalid allowedWeakCopyleft.scope");
        text(entry.reason, "allowedWeakCopyleft.reason");
      }
    }
  }
  if (Object.hasOwn(strip, "allowedSourceOnlyExternalDeps")) {
    requireThat(Array.isArray(strip.allowedSourceOnlyExternalDeps), "invalid allowedSourceOnlyExternalDeps");
    for (const entry of strip.allowedSourceOnlyExternalDeps) {
      record(entry, "allowedSourceOnlyExternalDeps entry", [
        "package", "license", "reason", "externalizedIn", "strippedOptionalDeps", "noticeRef",
      ]);
      text(entry.package, "allowedSourceOnlyExternalDeps.package");
      requireThat(/^[^*\s]+$/.test(entry.package), "allowedSourceOnlyExternalDeps.package must be non-wildcard");
      text(entry.license, "allowedSourceOnlyExternalDeps.license");
      requireThat(!forbiddenSourceOnlyLicRe.test(entry.license), "disallowed license in allowedSourceOnlyExternalDeps");
      text(entry.reason, "allowedSourceOnlyExternalDeps.reason");
      strings(entry.externalizedIn, "allowedSourceOnlyExternalDeps.externalizedIn", 1);
      entry.externalizedIn.forEach((p) => localPath(p));
      strings(entry.strippedOptionalDeps, "allowedSourceOnlyExternalDeps.strippedOptionalDeps", 0);
      localPath(entry.noticeRef);
    }
  }
  if (Object.hasOwn(strip, "allowedOAuthClientIds")) {
    requireThat(Array.isArray(strip.allowedOAuthClientIds), "invalid allowedOAuthClientIds");
    for (const entry of strip.allowedOAuthClientIds) {
      if (typeof entry === "string") {
        text(entry, "allowedOAuthClientIds");
      } else {
        record(entry, "allowedOAuthClientIds entry", ["provider", "clientId", "envOverride", "note"]);
        text(entry.provider, "allowedOAuthClientIds.provider");
        text(entry.clientId, "allowedOAuthClientIds.clientId");
        text(entry.envOverride, "allowedOAuthClientIds.envOverride");
        if (Object.hasOwn(entry, "note")) text(entry.note, "allowedOAuthClientIds.note");
      }
    }
  }
  for (const mapField of ["overrides", "vendoredOverrides", "overriddenNoopDependencies"]) {
    if (Object.hasOwn(strip, mapField)) {
      record(strip[mapField], mapField);
      for (const [name, value] of Object.entries(strip[mapField])) {
        text(name, mapField);
        text(value, mapField + "." + name);
      }
    }
  }
  const deps = strip.bannedDependencies;
  record(deps, "bannedDependencies", ["js", "rust"]);
  strings(deps.js, "bannedDependencies.js");
  strings(deps.rust, "bannedDependencies.rust", 0);
  for (const name of excluded) {
    requireThat(strip.deletePaths.includes(name), "missing delete rule for " + name);
  }
  requireThat(strip.preserveWorkflows.includes(".github/workflows/ci.yml"), "missing CI workflow");

  record(stubs, "stubs", [
    "$schema", "version", "description", "protectedStubs", "preserveUntouched", "themeOverrides",
  ]);
  requireThat(Number.isInteger(stubs.version) && stubs.version >= 1, "invalid stub manifest version");
  text(stubs.description, "stubs description");
  strings(stubs.protectedStubs, "protectedStubs");
  if (Object.hasOwn(stubs, "preserveUntouched")) strings(stubs.preserveUntouched, "preserveUntouched", 0);
  for (const doc of requiredProtectedRootDocs) {
    requireThat(stubs.protectedStubs.includes(doc), "root file is unprotected: " + doc);
  }
  requireThat(Array.isArray(stubs.themeOverrides) && stubs.themeOverrides.length > 0, "missing theme overrides");
  for (const item of stubs.themeOverrides) {
    record(item, "theme override", ["path", "reason", "scope"]);
    localPath(item.path);
    text(item.reason, "theme override reason");
    text(item.scope, "theme override scope");
  }
}

export function validateRecipes(dump) {
  record(dump.recipes, "recipes", Object.values(verbs));
  requireThat(Object.keys(dump.aliases).length === 0 && Object.keys(dump.modules).length === 0,
    "unexpected aliases or modules");
  for (const name of Object.values(verbs)) {
    const recipe = dump.recipes[name];
    requireThat(recipe && !recipe.private, "missing public recipe " + name);
    const params = recipe.parameters;
    const valid = name === "sync-upstream"
      ? params.length === 1 && params[0].name === "ref" && params[0].default === null
      : params.length === 0;
    requireThat(valid, "unexpected parameters for " + name);
  }
  const chain = dump.recipes.check.dependencies.map((dep) => dep.recipe);
  requireThat(chain.join(" ") === "build audit-privacy test-egress", "incomplete check recipe");
}

// Only accept the block layout used by the workflows. Check each checkout
// separately, and resolve the OS matrix inside its own job.
export function validateWorkflow(contents, file) {
  const fail = (ok, why) => requireThat(ok, file + " " + why);
  const lines = contents.split(/\r?\n/).map((line) => line.replace(/(?:^|\s)#.*$/, "").trimEnd()).filter(Boolean);
  const jobs = lines.indexOf("jobs:");
  fail(jobs >= 0 && lines.length > jobs + 1, "missing jobs");
  const header = lines.slice(0, jobs);
  fail(!header.some((line) => /^\s*pull_request(?:_target)?\s*:/.test(line)), "pull_request triggers are disabled");
  fail(header.includes("permissions: {}"), "top-level permissions must be {}");
  const runners = new Set(["ubuntu-24.04", "macos-15"]);
  const starts = [];
  for (const [i, line] of lines.entries()) {
    if (i <= jobs) continue;
    if (/^  [A-Za-z_][\w-]*:$/.test(line)) starts.push(i);
    else fail(/^    \S|^     /.test(line), "unsupported jobs layout");
    if (/\buses\s*["']?\s*:/.test(line)) {
      fail(/^      (?:- |  )uses: [\w.-]+\/[\w./-]+@[0-9a-f]{40}$/i.test(line),
        "actions must use full commit SHAs");
      fail(!/uses: actions\/upload-artifact@/i.test(line), "build artifact upload is disabled");
    }
  }
  fail(starts[0] === jobs + 1, "unsupported job declaration");
  for (const [n, start] of starts.entries()) {
    const job = lines.slice(start + 1, starts[n + 1]);
    fail(job.some((line) => /^    timeout-minutes:\s*\d+$/.test(line)), "expected timeout-minutes on job");
    const platforms = job.filter((line) => /^    runs-on: /.test(line));
    fail(platforms.length === 1, "expected one pinned runner per job");
    const platform = platforms[0].slice("    runs-on: ".length);
    if (platform === "${{ matrix.os }}") {
      const matrix = job.indexOf("      matrix:");
      fail(matrix > 0 && /^        os: \[.+\]$/.test(job[matrix + 1]) &&
        !job.some((line) => /^        include:/.test(line)), "unsupported OS matrix");
      const os = job[matrix + 1].slice("        os: [".length, -1).split(",");
      fail(os.every((item) => runners.has(item.trim())), "unpinned OS matrix");
    } else {
      fail(runners.has(platform), "unpinned runner");
    }
    const steps = job.indexOf("    steps:");
    fail(steps >= 0, "missing steps");
    let checkouts = 0;
    for (let i = steps + 1; i < job.length; i++) {
      if (!/uses: actions\/checkout@/i.test(job[i])) continue;
      checkouts++;
      const block = [];
      for (let j = i + 1; j < job.length && job[j].startsWith("        "); j++) block.push(job[j]);
      const withIndex = block.indexOf("        with:");
      const flag = block.indexOf("          persist-credentials: false");
      fail(withIndex >= 0 && flag > withIndex &&
        block.slice(withIndex + 1, flag).every((line) => line.startsWith("          ")),
        "checkout must disable credential persistence");
    }
    fail(checkouts > 0, "missing checkout step");
  }
}

export function validateFiles(files, strip) {
  requireThat(files.includes("AGENTS.md"), "root instructions missing from checkout");
  for (const file of files) {
    if (file !== "AGENTS.md") {
      requireThat(!/(?:^|\/)(?:AGENTS|CLAUDE)\.md$/i.test(file), "unexpected instruction file " + file);
    }
    requireThat(!/(?:^|\/)\.(?:agents|claude|cursor|cursorrules|codex|opencode|gemini|vscode|zed)(?:\/|$)/i.test(file),
      "unexpected editor configuration " + file);
    requireThat(!file.startsWith(".github/") || strip.preserveWorkflows.includes(file),
      "unlisted .github file " + file);
  }
}

export function inspectRepository() {
  const contract = JSON.parse(read("gnull-contract.json"));
  const strip = JSON.parse(read("strip-manifest.json"));
  const stubs = JSON.parse(read("fork-stubs-manifest.json"));
  validateMetadata(contract, strip, stubs);
  for (const entry of strip.deletePaths) {
    const name = localPath(entry);
    requireThat(!fs.lstatSync(path.join(root, name), { throwIfNoEntry: false }), "path still present " + name);
  }
  for (const entry of [...stubs.protectedStubs, ...(stubs.preserveUntouched ?? [])]) sourcePath(entry, true);
  for (const file of contract.securityModules) sourcePath(file);
  for (const item of stubs.themeOverrides) sourcePath(item.path);
  const patchesDir = path.join(root, "patches");
  const patchFiles = fs.existsSync(patchesDir) ? fs.readdirSync(patchesDir) : [];
  for (const entry of strip.allowedSourceOnlyExternalDeps ?? []) {
    for (const rel of entry.externalizedIn) sourcePath(rel);
    const noticeText = read(entry.noticeRef);
    requireThat(noticeText.includes(entry.package), "noticeRef missing package mention: " + entry.package);
    const slug = entry.package.replaceAll("/", "__");
    const encoded = encodeURIComponent(entry.package);
    for (const pf of patchFiles) {
      requireThat(!pf.includes(slug) && !pf.includes(encoded) && !pf.includes(entry.package),
        "patch modifies source-only external dep: " + pf);
    }
  }
  for (const file of strip.preserveWorkflows) {
    requireThat(/^\.github\/workflows\/[\w.-]+\.ya?ml$/.test(file) &&
      !/\/release\.ya?ml$/i.test(file), "invalid workflow path");
    validateWorkflow(read(file), file);
  }
  const options = { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 };
  const names = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], options);
  const files = names.split("\0").filter((file) =>
    file && fs.lstatSync(path.join(root, file), { throwIfNoEntry: false }));
  validateFiles(files, strip);
  for (const file of fs.readdirSync(path.join(root, ".github/workflows"))) {
    requireThat(strip.preserveWorkflows.includes(".github/workflows/" + file), "unlisted workflow " + file);
  }
  sourcePath("Justfile");
  validateRecipes(JSON.parse(execFileSync("just", ["--dump", "--dump-format", "json"], options)));
  console.log("Repository metadata, recipes and workflows checked (" + files.length + " paths).");
  return { contract, strip, stubs, files };
}

if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) inspectRepository();

const SPDX_MIT_BODY =
  'Permission is hereby granted, free of charge, to any person obtaining a copy ' +
  'of this software and associated documentation files (the "Software"), to deal ' +
  'in the Software without restriction, including without limitation the rights ' +
  'to use, copy, modify, merge, publish, distribute, sublicense, and/or sell ' +
  'copies of the Software, and to permit persons to whom the Software is ' +
  'furnished to do so, subject to the following conditions: ' +
  'The above copyright notice and this permission notice shall be included in all ' +
  'copies or substantial portions of the Software. ' +
  'THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR ' +
  'IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, ' +
  'FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE ' +
  'AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER ' +
  'LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, ' +
  'OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE ' +
  'SOFTWARE.';

export function validateSpdxMitLicense(contents) {
  requireThat(typeof contents === "string" && contents.trim().length > 0, "empty LICENSE file");
  const lines = contents.split(/\r?\n/);
  const bodyIndex = lines.findIndex((line) => line.trim().startsWith("Permission is hereby granted"));
  requireThat(bodyIndex >= 0, "LICENSE missing MIT permission body");
  const headerLines = lines.slice(0, bodyIndex);
  let copyrightCount = 0;
  for (const raw of headerLines) {
    const line = raw.trim();
    if (!line) continue;
    if (line === "MIT License" || line === "The MIT License (MIT)") continue;
    if (/^Copyright\s+(?:\(c\)\s+)?\d{4}(?:\s*[-–,]\s*\d{4})?\s+\S+/i.test(line)) {
      copyrightCount++;
      continue;
    }
    requireThat(false, "unexpected header line in LICENSE before MIT body: " + line);
  }
  requireThat(copyrightCount > 0, "LICENSE missing Copyright line");
  const normalizedBody = lines.slice(bodyIndex).join(" ").replace(/\s+/g, " ").trim();
  requireThat(normalizedBody === SPDX_MIT_BODY, "LICENSE body deviates from canonical SPDX MIT text");
}

// The firewall declares hostnames as data. Match only the complete literal
// declaration, including its serialized or compiled form, never a URL.
export function firewallLiterals(source) {
  const match = /const BANNED_HOST_SUFFIXES:[^=]+?= (\[[^\]]+\])/.exec(source);
  requireThat(match, "missing static firewall table");
  const names = JSON.parse(match[1].replace(/,\s*\]/, "]"));
  strings(names, "firewall suffixes", 2);
  requireThat(names.every((value) => /^[\w.-]+$/.test(value)), "expected bare firewall suffixes");
  const table = JSON.stringify(names);
  const escape = (name) => name.replaceAll(".", "\\.");
  // Bun stores consecutive bytecode string records separately from the JS.
  // Shared names may already have been interned, so verify their full order.
  const bytes = new RegExp(names.slice(1).map(escape).join("[\\s\\S]{8,12}"));
  return {
    source: (text) => text.replace(match[0], ""),
    compiled(text) {
      const serialized = JSON.stringify(match[1]).slice(1, -1);
      const content = text.replace(serialized, "").replace(match[1], "");
      if (!content.includes(table)) return content;
      return content.replace(table, "").replace(bytes, "");
    },
  };
}

// Vite appends an eight-character digest to each emitted asset name.
// Resolve the original source and its license independently of the build.
export function webFontSource(file) {
  requireThat(/^[\w-]+\.(?:ttf|woff2?|otf)$/i.test(file), "invalid font asset name");
  const source = file.replace(/-[\w-]{8}\./, ".");
  if (source.startsWith("KaTeX_")) {
    return { source: "packages/ui/node_modules/katex/dist/fonts/" + source, notice: "LICENSE-KATEX" };
  }
  if (source.startsWith("OpenMono-")) {
    return { source: "packages/app/src/assets/fonts/" + source, notice: "OpenMono-OFL.txt" };
  }
  const family = source.split("-")[0];
  const name = ({
    NotoSansArabic: "NotoArabic",
    NotoNaskhArabic: "NotoArabic",
    LiberationMono: "Liberation",
    LiberationSans: "Liberation",
    LiberationSerif: "Liberation",
  })[family] ?? family;
  return { source: "packages/gui-plugins/node_modules/@betteroffice/fonts/assets/" + source, notice: "OFL-" + name + ".txt" };
}

export function verifyNoticeCopy(original, copy, file) {
  requireThat(original?.length > 0 && copy?.equals(original), "missing or outdated notice: " + file);
}
