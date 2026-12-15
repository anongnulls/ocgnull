import { defineConfig } from "drizzle-kit"
import { profileDatabase } from "@opencode/util/database-path"
import { roots } from "@opencode/util/global-roots"

export default defineConfig({
  dialect: "sqlite",
  schema: ["./src/**/*.sql.ts", "./src/**/sql.ts"],
  out: "./migration",
  dbCredentials: {
    url: profileDatabase(roots("ocgnull").data, process.env.OCGNULL_CHANNEL || "local"),
  },
})
