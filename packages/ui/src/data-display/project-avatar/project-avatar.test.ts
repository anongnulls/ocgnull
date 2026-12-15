import { createHash } from "crypto"
import { describe, expect, test } from "bun:test"
import { displayName, getProjectAvatarSource } from "./project-avatar"

test("project names ignore trailing path separators only", () => {
  expect(displayName({ worktree: "/".repeat(20_000) + "project/\\/" })).toBe("project")
  expect(displayName({ worktree: "/" })).toBe("/")
  expect(displayName({ name: "chosen", worktree: "C:\\project\\" })).toBe("chosen")
})

describe("getProjectAvatarSource", () => {
  test("prefers a chosen image, then a chosen color, then the automatic icon", () => {
    expect(getProjectAvatarSource("abc", { override: "data:image/png;base64,AA==", url: "data:auto" })).toBe(
      "data:image/png;base64,AA==",
    )
    expect(getProjectAvatarSource("abc", { color: "blue", url: "data:auto" })).toBeUndefined()
    expect(getProjectAvatarSource("abc", { url: "data:auto" })).toBe("data:auto")
  })

  test("does not emit remote opencode.ai favicon URLs for the OpenCode repository", () => {
    const id = createHash("sha1").update("git-remote:github.com/anomalyco/opencode").digest("hex")

    expect(getProjectAvatarSource(id)).toBeUndefined()
    expect(getProjectAvatarSource(id, { override: "data:custom" })).toBe("data:custom")
    expect(getProjectAvatarSource(id, { color: "blue" })).toBeUndefined()
  })
})
