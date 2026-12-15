/// <reference path="./parser-assets.d.ts" />
import type { addDefaultParsers } from "@opentui/core"
import bash from "tree-sitter-bash/tree-sitter-bash.wasm" with { type: "file" }
import highlights from "tree-sitter-bash/queries/highlights.scm" with { type: "file" }

// Resolve the additional grammar and its matching query locally, including in the compiled CLI.
const parsers: Parameters<typeof addDefaultParsers>[0] = [
  { filetype: "bash", wasm: bash, queries: { highlights: [highlights] } },
]

export default { parsers }
