export * as ToolSearch from "./search.js"

import { ToolFailure } from "@opencode/ai/effect"
import { Effect } from "effect"
import path from "node:path"
import { FileAccess } from "../file-access.js"
import { Permission } from "../permission.js"
import { Environment } from "../environment/index.js"
import { FileSystem } from "../filesystem.js"

/** Refuses a search where none can run yet: it needs a ripgrep binary the environment's spawner can start. */
export const available = (environment: Environment.Interface) =>
  environment.rg
    ? Effect.void
    : Effect.fail(new ToolFailure({ message: `Search is not available on ${environment.id} yet.` }))

export const pathType = (files: Environment.Files, absolute: string, display: string) =>
  Environment.typeFollowing(files, absolute).pipe(
    Effect.catchTag("Environment.NotFound", () =>
      Effect.fail(new ToolFailure({ message: `Search path does not exist: ${display}` })),
    ),
  )

// Use the approved roots, including both names of a symlink, rather than resolving
// the same user-supplied path again after the search started. Skip unapproved files
// without asking for permission hundreds of times during a recursive search.
export function scope(
  target: FileAccess.Target,
  context: FileAccess.Invocation,
  permission: Permission.Interface,
  file = false,
) {
  if (!target.environment.local && context.agent !== "explore") return {}
  const roots = FileAccess.resources(target)
  let previous: { relative: string; allowed: boolean } | undefined
  const readable = (relative: string) => {
    if (previous?.relative === relative) return Effect.succeed(previous.allowed)
    return permission
      .allows({
        action: "read",
        resources: roots.map((root) => path.posix.join(root, relative)),
        ...Permission.invocation(context),
      })
      .pipe(
        Effect.orElseSucceed(() => false),
        Effect.tap((allowed) =>
          Effect.sync(() => {
            previous = { relative, allowed }
          }),
        ),
      )
  }
  return { restricted: target, readable: file ? undefined : readable }
}

// Fetches one result past the limit so truncation can be reported without a second search.
export const bounded = <A, E, R>(limit: number, search: (limit: number) => Effect.Effect<readonly A[], E, R>) =>
  search(limit + 1).pipe(
    Effect.timeoutOrElse({
      duration: FileSystem.DEFAULT_SEARCH_TIMEOUT_MS,
      orElse: () =>
        Effect.fail(
          new ToolFailure({
            message: `Search timed out after ${FileSystem.DEFAULT_SEARCH_TIMEOUT_MS / 1_000} seconds. Consider using a more specific path or pattern.`,
          }),
        ),
    }),
    Effect.map((items) => ({ items: items.slice(0, limit), truncated: items.length > limit })),
  )
