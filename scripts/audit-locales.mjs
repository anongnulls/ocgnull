const app = "packages/app/src/runtime/i18n/"
const desktop = app + "desktop-native.ts"
const pair = /\bocgnull pair\b/
const instructions = new Map([
  ["desktop.cli.installed.message", /\bocgnull\b/],
  ["provider.connect.claudeAgent.description", /\bOCGNULL_CLAUDE_PATH\b/],
  ["server.connect.scan.description", pair],
  ["server.connect.scan.invalid", pair],
  ["server.connect.link.invalid", pair],
  ["server.connect.link.expired", pair],
  ["server.connect.link.legacy", pair],
  ["server.connect.password.hint", /\bocgnull service get password\b/],
  ["project.settings.worktree.startup.hint.base", /\$OCGNULL_WORKTREE_BASE\b/],
  ["project.settings.worktree.startup.hint.new", /\$OCGNULL_WORKTREE_PATH\b/],
])
const product =
  /ocgnull|open[\s-]*code|опен[\s-]*[цк]од|اوپن\s*کوڈ|އޮޕަން\s*ކޯޑް|anomal[iy]\s*innovations|anomalyco|anoma\.ly|sst\.dev/iu
const account =
  /^(?:session\.(?:freeLimit|go)|provider\.connect\.console\.|settings\.extensions\.console\.|usage\.callout\.credits\.)/

// Distinguish plan names from Latin words such as the Turkmen "Goşmaça".
const plan = /(?<![\p{Script=Latin}\d_])(?:Go|Zen|Consoleu?|Use balance)(?![\p{Script=Latin}\d_])/u

// Check displayed values only. Internal lookup keys can include provider IDs.
export function validMessage(key, value) {
  if (key === "desktop.menu.app") return value === "ocgnull"
  const literal = instructions.get(key)
  if (literal && !literal.test(value)) return false
  if (literal) value = value.replace(literal, "")
  if (key === "desktop.cli.installed.message" && !value.includes("{{path}}")) return false
  if (key === "settings.experimental.row.mcpApps.overridden") {
    if (!/\bOCGNULL_FLAGS\b/.test(value)) return false
    value = value.replace(/\bOCGNULL_FLAGS\b/, "")
  }
  const text = value.normalize("NFKC").replace(/\p{Cf}/gu, "")
  if (key === "settings.about.copyright" && text === "© Anomaly Innovations, Inc.") return true
  if (account.test(key) && plan.test(text)) return false
  if (key.startsWith("error.page.report.") && /discord/i.test(text)) return false
  if (key === "settings.about.typeset" && /\b(?:Inter|OpenMono)\b/.test(text)) return false
  if (key === "settings.about.website" && /localhost/i.test(text)) return false
  if (/^settings\.about\.first(Published|Illustrated)$/.test(key) && /Missouri|London/i.test(text)) return false
  if ((key === "dialog.model.unpaid.viewMoreProviders" || key === "home.providerTip") && /\p{Nd}/u.test(text)) return false
  return !product.test(text)
}

// Translations may reorder placeholders but must supply the same arguments.
export function placeholders(value) {
  return (value.match(/\{\{[^{}]+\}\}/g) ?? []).sort().join(" ")
}

// Parse static dictionaries without importing application or plugin code.
export function auditLocales({ ts, files, read, fail, pass }) {
  const sources = files.filter((file) =>
    /^packages\/.*\/i18n\/[^/]+\.ts$/.test(file) &&
    !/\.(?:test|spec)\.ts$/.test(file) &&
    file !== app + "machine.ts",
  )
  const languages = new Set()
  const translated = new Set([app, "packages/ui/src/i18n/"])
  const english = new Map()
  const primary = (file) => file === desktop || file.endsWith("/en.ts")
  sources.sort((a, b) => Number(primary(b)) - Number(primary(a)))
  let messages = 0
  let invalid = 0
  for (const file of sources) {
    const source = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest)
    const group = file.slice(0, file.lastIndexOf("/") + 1)
    if (!primary(file)) translated.add(group)
    const keys = new Set()
    let problem
    function reject(reason, node) {
      const line = node ? source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1 : 0
      problem ??= reason + " in " + file + (line ? ":" + line : "")
    }
    function inspect(name, node) {
      if (!node) return
      if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) node = node.expression
      if (file === desktop && name === "DESKTOP_NATIVE_LOCALES" && ts.isArrayLiteralExpression(node)) {
        for (const locale of node.elements) {
          if (ts.isStringLiteral(locale)) languages.add(locale.text)
          else reject("Expected a language code", locale)
        }
      }
      if (!ts.isObjectLiteralExpression(node)) return
      for (const prop of node.properties) {
        if (file === app + "en.ts" && ts.isSpreadAssignment(prop) && prop.expression.text === "DESKTOP_NATIVE_ENGLISH")
          continue
        if (
          !ts.isPropertyAssignment(prop) ||
          !ts.isStringLiteralLike(prop.initializer) ||
          !(ts.isStringLiteral(prop.name) || ts.isIdentifier(prop.name))
        ) {
          reject("Expected a static translation", prop)
          continue
        }
        const key = prop.name.text
        const value = prop.initializer.text
        const id = group + key
        if (file !== desktop && keys.has(key)) reject("Duplicate translation", prop)
        keys.add(key)
        messages++
        if (!validMessage(group === app ? key : "", value)) reject("Unexpected name or incorrect instruction", prop)
        if (primary(file)) english.set(id, placeholders(value))
        else if (english.has(id) && english.get(id) !== placeholders(value)) reject("Translation placeholder mismatch", prop)
      }
    }
    if (source.parseDiagnostics.length) reject("Invalid translation source")
    for (const statement of source.statements) {
      if (ts.isExportAssignment(statement)) inspect("", statement.expression)
      if (ts.isVariableStatement(statement)) {
        for (const decl of statement.declarationList.declarations) inspect(decl.name.text, decl.initializer)
      }
    }
    if (!keys.size) reject("Missing dictionary")
    if (group === app) {
      if (file !== app + "en.ts" && !keys.has("desktop.menu.app")) reject("Missing menu name")
      for (const key of instructions.keys()) {
        // English imports native messages from desktop-native.ts.
        if (key.startsWith("desktop.") ? file === app + "en.ts" : file === desktop) continue
        if (!keys.has(key)) reject("Missing instruction " + key)
      }
    }
    if (problem) {
      invalid++
      fail(problem)
    }
  }
  if (!languages.has("en")) return fail("Missing desktop language list")
  for (const locale of languages) {
    for (const dir of translated) {
      if (!sources.includes(dir + locale + ".ts")) {
        invalid++
        fail("Missing translation file in " + dir)
      }
    }
  }
  if (!invalid) pass("Checked " + messages + " localized values in " + sources.length + " files")
}
