import { profileDatabase } from "@opencode/util/database-path"
import { OPENCODE_CHANNEL } from "./version"

export function databasePath(data: string) {
  return profileDatabase(data, OPENCODE_CHANNEL)
}
