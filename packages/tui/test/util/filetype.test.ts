import { describe, expect, test } from "bun:test"
import { TreeSitterClient } from "@opentui/core"
import { tmpdir } from "../fixture/fixture"
import parsers from "../../src/parsers-config"
import { filetype } from "../../src/util/filetype"

describe("util.filetype", () => {
  test("maps filenames to presentation languages", () => {
    expect(filetype("component.tsx")).toBe("typescript")
    expect(filetype("script.js")).toBe("typescript")
    expect(filetype("main.py")).toBe("python")
    expect(filetype("README.unknown")).toBeUndefined()
  })

  test("maps shell filenames to the registered bash parser", () => {
    const languages = ["script.sh", "script.bash", "script.zsh", "script.ksh"].map(filetype)
    expect(languages).toEqual(["bash", "bash", "bash", "bash"])
    expect(parsers.parsers.some((parser) => languages.every((language) => language === parser.filetype))).toBe(true)
  })

  test("highlights shell commands from the packaged parser without a download", async () => {
    await using temporary = await tmpdir()
    const client = new TreeSitterClient({ dataPath: temporary.path, initTimeout: 30000 })
    try {
      await client.initialize()
      for (const parser of parsers.parsers) client.addFiletypeParser(parser)
      const result = await client.highlightOnce('echo "hello"', "bash")
      expect(result.error).toBeUndefined()
      expect(result.highlights).toContainEqual([0, 4, "function"])
    } finally {
      await client.destroy()
    }
  }, 35000)

  test("uses none for missing filenames", () => {
    expect(filetype()).toBe("none")
    expect(filetype("")).toBe("none")
  })
})
