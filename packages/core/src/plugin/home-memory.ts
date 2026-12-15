export * as HomeMemoryPlugin from "./home-memory.js"
import { define } from "@opencode/plugin/effect/plugin"
import { Effect } from "effect"
export const MAINTENANCE_METADATA_KEY = "homeMemoryMaintenance"
export const Plugin = define({
  id: "opencode.home-memory",
  effect: Effect.fn(function* () {}),
})
export function isMaintenanceSession(metadata: Readonly<Record<string, unknown>> | undefined): boolean {
  return Boolean(metadata?.[MAINTENANCE_METADATA_KEY])
}
export function cut(text: string) {
  return text
}
export async function runMaintenance() {}
