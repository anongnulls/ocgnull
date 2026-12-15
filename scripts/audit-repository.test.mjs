import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  inspectRepository,
  firewallLiterals,
  localPath,
  validateFiles,
  validateMetadata,
  validateRecipes,
  validateSpdxMitLicense,
  validateWorkflow,
  webFontSource,
  verifyNoticeCopy,
} from "./audit-repository.mjs";

test("the checkout and public recipes match the manifests", () => { inspectRepository(); });

test("root LICENSE validator accepts canonical SPDX MIT and rejects prepended or appended clauses", () => {
  const actual = readFileSync(new URL("../LICENSE", import.meta.url), "utf8");
  validateSpdxMitLicense(actual);
  assert.throws(
    () => validateSpdxMitLicense("Additional Restriction: Do not redistribute.\n\n" + actual),
    /unexpected header line in LICENSE/,
  );
  assert.throws(
    () => validateSpdxMitLicense(actual + "\nAdditional Restriction: No commercial use.\n"),
    /deviates from canonical SPDX MIT/,
  );
  assert.throws(
    () => validateSpdxMitLicense(actual.replace(/^Copyright .*$/gm, "")),
    /missing Copyright line/,
  );
});

const metadata = ["gnull-contract", "strip-manifest", "fork-stubs-manifest"].map((name) =>
  JSON.parse(readFileSync(new URL("../" + name + ".json", import.meta.url), "utf8")),
);

test("manifests agree on the upstream and declare complete rules", () => {
  validateMetadata(...metadata);
  for (const change of [
    ([contract]) => { contract.baselineCommit = "a".repeat(12); },
    ([contract]) => { contract.commands.check = "just build"; },
    ([contract]) => { contract.refPolicy.allowSha = "true"; },
    ([contract]) => { contract.other = true; },
    ([, strip]) => { strip.upstreamBaselineTag += "-old"; },
    ([, strip]) => { strip.bannedDependencies.js = []; },
    ([, strip]) => { delete strip.bannedDomains; },
    ([, strip]) => { delete strip.bannedDependencies.rust; },
    ([, strip]) => { strip.extra = true; },
    ([, strip]) => { strip.overrides = { pkg: false }; },
    ([, strip]) => { strip.deletePaths = strip.deletePaths.filter((p) => p !== ".vscode"); },
    ([, , stubs]) => { stubs.protectedStubs = stubs.protectedStubs.filter((p) => p !== "AGENTS.md"); },
    ([, , stubs]) => { stubs.protectedStubs = stubs.protectedStubs.filter((p) => p !== "NOTICE"); },
    ([, strip]) => { strip.pinnedBinaryDigests = { "bad.pdf": "not-a-sha" }; },
    ([, strip]) => { strip.allowedSourceOnlyExternalDeps = [{ package: "@bad/*", license: "MIT", reason: "x", externalizedIn: ["a"], strippedOptionalDeps: [], noticeRef: "NOTICE" }]; },
    ([, strip]) => { strip.allowedSourceOnlyExternalDeps = [{ package: "foo", license: "GPL-3.0-only", reason: "x", externalizedIn: ["a"], strippedOptionalDeps: [], noticeRef: "NOTICE" }]; },
    ([contract]) => { contract.$schema = "https://json-schema.org/draft/2020-12/schema"; },
    ([contract, strip]) => { contract.historyMode = "scrubbed-baseline"; strip.historyMode = "upstream-ancestry"; },
    ([, , stubs]) => { stubs.themeOverrides[0].reason = "  "; },
    ([, , stubs]) => { delete stubs.themeOverrides[0].scope; },
    ([, , stubs]) => { stubs.themeOverrides = []; },
  ]) {
    const inputs = structuredClone(metadata);
    change(inputs);
    assert.throws(() => validateMetadata(...inputs), /Repository audit/);
  }
});

test("paths are relative to the source root", () => {
  assert.equal(localPath("packages/ui/"), "packages/ui");
  for (const file of ["", "/", "/tmp/other", "../other", "x/y/../../other", "D:\\tmp\\other", "x//file", ".git/config"]) {
    assert.throws(() => localPath(file), /Repository audit/);
  }
});

test("detects unlisted workflows, hidden editor config and nested instructions", () => {
  const valid = ["AGENTS.md", ".github/workflows/ci.yml"];
  validateFiles(valid, metadata[1]);
  for (const file of [".github/workflows/other.yaml", "src/.vscode/settings.json", "deep/path/AGENTS.md"]) {
    assert.throws(() => validateFiles([...valid, file], metadata[1]), /Repository audit/);
  }
});

const checkout = [
  "      - name: Checkout",
  "        uses: actions/checkout@" + "a".repeat(40),
  "        with:",
  "          persist-credentials: false",
];
const workflow = [
  "permissions: {}",
  "jobs:",
  "  verify:",
  "    runs-on: ${{ matrix.os }}",
  "    timeout-minutes: 30",
  "    permissions:",
  "      contents: read",
  "    strategy:",
  "      matrix:",
  "        os: [ubuntu-24.04, macos-15]",
  "    steps:",
  ...checkout,
].join("\n");

test("checks each job, action pin and checkout separately", () => {
  validateWorkflow(workflow, "ci.yml");
  for (const input of [
    "on:\n  pull_request:\n" + workflow,
    workflow.replace("permissions: {}", "permissions:\n  contents: read"),
    workflow.replace("    timeout-minutes: 30\n", ""),
    workflow.replace("ubuntu-24.04", "ubuntu-latest"),
    workflow.replace("a".repeat(40), "main"),
    workflow.replace("false", "true"),
    workflow + "\n" + checkout.slice(0, 2).join("\n"),
    workflow + "\n      - uses: actions/setup-node@v4",
    workflow + "\n  additional:\n    runs-on: macos-latest\n    timeout-minutes: 30",
  ]) {
    assert.throws(() => validateWorkflow(input, "ci.yml"), /Repository audit/);
  }
});

test("check must run the full build and both verification recipes", () => {
  const recipes = Object.fromEntries(
    Object.values(metadata[0].commands).map((cmd) => [cmd.split(" ")[1], { parameters: [] }]),
  );
  recipes["sync-upstream"].parameters = [{ name: "ref", default: null }];
  recipes.check.dependencies = ["build", "audit-privacy", "test-egress"].map((recipe) => ({ recipe }));
  const dump = { recipes, aliases: {}, modules: {} };
  validateRecipes(dump);
  assert.throws(() => validateRecipes({ ...dump, aliases: { quick: {} } }), /Repository audit/);
  recipes.check.dependencies.pop();
  assert.throws(() => validateRecipes(dump), /Repository audit/);
});

test("a host in the firewall table is still disallowed outside it", () => {
  const hosts = ["example.invalid", "metrics.example.invalid", "other.invalid"];
  const array = JSON.stringify(hosts);
  const declaration = "const BANNED_HOST_SUFFIXES: readonly string[] = " + array;
  const table = firewallLiterals(declaration);
  const extra = "fetch('https://metrics.example.invalid/path')";
  assert.equal(table.source(declaration + extra), extra);
  assert.equal(table.compiled(array + extra), extra);
  assert.equal(table.compiled(JSON.stringify(hosts.slice(1))), JSON.stringify(hosts.slice(1)));
  assert.throws(() => firewallLiterals("const hosts = [];"));
});

import { checkStyles, chromatic } from "./audit-colors.mjs";

test("CSS declarations inherit their theme scope, including nested rules and selector lists", () => {
  function errors(style) {
    const issues = [];
    const base = readFileSync(new URL("../packages/app/src/index.css", import.meta.url), "utf8");
    checkStyles(["test.css"], () => base + "\n" + style, (issue) => issues.push(issue));
    return issues;
  }
  const alternate = ':root:not([data-theme="oc-2"])';
  const nested = '{ & .chip { color: #f00; } }';
  assert.deepEqual(errors(alternate + nested), []);
  assert.ok(errors(alternate + ", .active " + nested).some((msg) => msg.includes("Chromatic")));
  assert.ok(errors('html[data-theme="oc-2"] { & button { box-shadow: 1px 2px #000; } }')
    .some((msg) => msg.includes("Visible box-shadow")));
  assert.equal(chromatic("#efefef11 rgb(24 24 24 / 50%)"), false);
  assert.equal(chromatic("oklch(0.7 0.1 240)"), true);
});

import { placeholders, validMessage } from "./audit-locales.mjs";

test("translations keep literal commands and identifiers in their instructions", () => {
  for (const [key, value] of [
    ["desktop.menu.app", "ocgnull"],
    ["desktop.cli.installed.message", "CLI {{path}} に「ocgnull」をインストールしました。"],
    ["server.connect.scan.description", "ከocgnull pair የሚታየውን QR ኮድ ይቃኙ።"],
    ["server.connect.password.hint", "ocgnull pair를 실행하세요."],
    ["project.settings.worktree.startup.hint.base", "$OCGNULL_WORKTREE_BASE로 설정하세요."],
    ["provider.connect.claudeAgent.description", "Set OCGNULL_CLAUDE_PATH."],
    ["settings.about.copyright", "© Anomaly Innovations, Inc."],
    ["provider.connect.opencode.name", "Workspace"],
    ["desktop.menu.go", "Go"],
    ["session.goLimit.extraUsage", "Goşmaça peýdalanmak"],
  ]) assert.equal(validMessage(key, value), true, key);
});

test("translations reject stale names, altered commands and unrelated branding", () => {
  for (const [key, value] of [
    ["desktop.menu.app", "Ocgnull"],
    ["settings.tab.about", "About ocgnull"],
    ["desktop.cli.installed.message", "Run ocgnull"],
    ["server.connect.scan.description", "QR コードをスキャンします。"],
    ["server.connect.link.legacy", "Run ocgnull pair2"],
    ["server.connect.scan.invalid", "Use ocgnull pair to connect to ocgnull"],
    ["server.connect.password.hint", "ocgnull service get contraseña"],
    ["server.connect.password.hint", "ocgnull service get password"],
    ["project.settings.worktree.startup.hint.new", "$ocgnull_worktree_path"],
    ["provider.connect.claudeAgent.description", "Set an executable."],
    ["settings.about.typeset", "Inter and OpenMono"],
    ["settings.about.website", "localhost"],
    ["home.providerTip", "Over 75 providers"],
    ["settings.about.copyright", "Support from Anomaly Innovations, Inc."],
    ["settings.about.copyright", "© Anomali Innovations, Inc."],
    ["settings.extensions.manageConfig", "Управљајте у опенцоде.јсон"],
    ["settings.extensions.console.connect", "Poveži se s Consoleu"],
    ["session.goAction.upgrade", "Upgrade to Go Plus"],
    ["error.page.report.discord", "в Discord"],
    ["", "Try oPeN-CoDe"],
    ["", "OPENCODE_DESKTOP_MEMORY_LOG"],
    ["", "Setup with ocgnull"],
  ]) assert.equal(validMessage(key, value), false, key);
});

test("translations may reorder placeholders without adding, losing or duplicating them", () => {
  const expected = placeholders("{{name}} resets at {{time}}");
  assert.equal(placeholders("À {{time}}, réinitialiser {{name}}"), expected);
  for (const value of ["{{name}}", "{{product}} {{name}} {{time}}", "{{time}} {{name}} {{name}}"]) {
    assert.notEqual(placeholders(value), expected);
  }
});

test("font assets resolve to the original release files and matching notices", () => {
  const katex = webFontSource("KaTeX_Caligraphic-Regular-Di6jR-x-.woff2");
  assert.equal(katex.notice, "LICENSE-KATEX");
  assert.ok(katex.source.endsWith("/KaTeX_Caligraphic-Regular.woff2"));
  assert.equal(webFontSource("OpenMono-icons-BZw0XPTJ.woff2").notice, "OpenMono-OFL.txt");
  assert.equal(webFontSource("LiberationSerif-Regular-abcDEF12.ttf").notice, "OFL-Liberation.txt");
  assert.equal(webFontSource("NotoNaskhArabic-Regular-abcDEF12.ttf").notice, "OFL-NotoArabic.txt");
  assert.equal(webFontSource("SourceSans3-Italic-DEUbTBRZ.ttf").notice, "OFL-SourceSans3.txt");
  assert.throws(() => webFontSource("../font.ttf"));
});

test("notice verification rejects missing, empty and stale copies", () => {
  const original = Buffer.from("notice");
  verifyNoticeCopy(original, Buffer.from("notice"), "correct");
  for (const copy of [undefined, Buffer.alloc(0), Buffer.from("older")]) {
    assert.throws(() => verifyNoticeCopy(original, copy, "fixture"), /missing or outdated notice: fixture/);
  }
  assert.throws(() => verifyNoticeCopy(Buffer.alloc(0), Buffer.alloc(0), "empty"));
});
