import { afterEach, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { readdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { discoverEditorConnection, editorIntegration, editorPort, normalizePromptContent, openEditor } from "../src/editor"
import { tmpdir } from "./fixture/fixture"

const env = ["EDITOR", "VISUAL", "OCGNULL_HOME", "OCGNULL_EDITOR_LOCK_DIR", "OCGNULL_ZED_DB", "OPENCODE_ZED_DB"]
const previous = new Map(env.map((key) => [key, process.env[key]]))

afterEach(() => {
  for (const [key, value] of previous) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

function renderer(events: string[] = []) {
  return {
    async suspend() {
      events.push("suspend")
    },
    async resume() {
      events.push("resume")
    },
  }
}

test("rejects when the external editor cannot start", async () => {
  await using tmp = await tmpdir()
  process.env.OCGNULL_HOME = tmp.path
  delete process.env.VISUAL
  process.env.EDITOR = "ocgnull-editor-that-does-not-exist"

  await expect(openEditor({ value: "original", renderer: renderer() as never })).rejects.toThrow()
  expect(await readdir(path.join(tmp.path, "tmp"))).toEqual([])
})

test.skipIf(process.platform === "win32")("returns the edited prompt and resumes the renderer", async () => {
  await using tmp = await tmpdir()
  const script = path.join(tmp.path, "editor.sh")
  await writeFile(script, '#!/bin/sh\nprintf "%s" "$1" > "$OCGNULL_HOME/used"\nprintf edited >> "$1"\n', {
    mode: 0o755,
  })
  delete process.env.VISUAL
  process.env.EDITOR = script
  process.env.OCGNULL_HOME = tmp.path
  const events: string[] = []

  expect(await openEditor({ value: "original ", renderer: renderer(events) as never })).toBe("original edited")
  expect(events).toEqual(["suspend", "resume"])
  const file = await Bun.file(path.join(tmp.path, "used")).text()
  expect(path.dirname(path.dirname(file))).toBe(path.join(tmp.path, "tmp"))
  expect(await readdir(path.join(tmp.path, "tmp"))).toEqual([])
})

test("editor connections require a valid port or an explicitly configured lock directory", async () => {
  await using tmp = await tmpdir()
  const project = path.join(tmp.path, "repo")
  const locks = path.join(tmp.path, "ide")
  await Bun.write(path.join(locks, "4400.lock"), JSON.stringify({ workspaceFolders: [tmp.path] }))
  await Bun.write(path.join(locks, "4401.lock"), JSON.stringify({ workspaceFolders: [project] }))
  await Bun.write(path.join(locks, "4402invalid.lock"), JSON.stringify({ workspaceFolders: [project] }))
  for (const invalid of ["0", "65536", "4402invalid", "12.5"]) expect(editorPort(invalid)).toBeUndefined()
  delete process.env.OCGNULL_EDITOR_LOCK_DIR
  expect(discoverEditorConnection(project)).toBeUndefined()
  process.env.OCGNULL_EDITOR_LOCK_DIR = locks
  expect(discoverEditorConnection(project)?.url).toBe("ws://127.0.0.1:4401")
  expect(discoverEditorConnection(path.dirname(tmp.path))).toBeUndefined()
})

test("Zed selection reads only the explicitly selected database", async () => {
  await using tmp = await tmpdir()
  const file = path.join(tmp.path, "db.sqlite")
  const db = new Database(file)
  try {
    db.exec(`
      CREATE TABLE items (kind, item_id, workspace_id, pane_id, active);
      CREATE TABLE panes (pane_id, workspace_id, active);
      CREATE TABLE workspaces (workspace_id, paths, timestamp);
      CREATE TABLE editors (item_id, workspace_id, buffer_path, contents);
      CREATE TABLE editor_selections (editor_id, workspace_id, start, end);
      INSERT INTO items VALUES ('Editor', 1, 1, 1, 1);
      INSERT INTO panes VALUES (1, 1, 1);
      INSERT INTO editors VALUES (1, 1, 'sample.ts', 'hello');
      INSERT INTO editor_selections VALUES (1, 1, 1, 4);
    `)
    db.query("INSERT INTO workspaces VALUES (1, ?, 'today')").run(JSON.stringify([tmp.path]))
  } finally {
    db.close()
  }
  delete process.env.OCGNULL_ZED_DB
  process.env.OPENCODE_ZED_DB = file
  expect(await editorIntegration.selection(tmp.path)).toEqual({ type: "unavailable" })
  process.env.OCGNULL_ZED_DB = file
  expect(await editorIntegration.selection(tmp.path)).toMatchObject({
    type: "selection",
    selection: { source: "zed", ranges: [{ text: "ell" }] },
  })
})

test("says which variable to set when no external editor is configured", async () => {
  delete process.env.VISUAL
  delete process.env.EDITOR
  let suspended = false
  const renderer = {
    suspend() {
      suspended = true
    },
    resume() {},
    requestRender() {},
    currentRenderBuffer: { clear() {} },
  }

  await expect(openEditor({ value: "original", renderer: renderer as never })).rejects.toThrow("$EDITOR")
  expect(suspended).toBe(false)
})

test("normalizes a single trailing editor newline for one-line prompts", () => {
  expect(normalizePromptContent("hello\n")).toBe("hello")
  expect(normalizePromptContent("hello\r\n")).toBe("hello")
})

test("preserves multiline prompts that end with a newline", () => {
  expect(normalizePromptContent("hello\nworld\n")).toBe("hello\nworld\n")
})
