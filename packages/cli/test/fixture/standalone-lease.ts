import { createHmac } from "node:crypto"
import { createInterface } from "node:readline"

const fd = process.argv.indexOf("--bootstrap-fd")
if (fd === -1 || process.argv[fd + 1] !== "0") process.exit(1)
if (Object.keys(process.env).some((key) => /^(OCGNULL|OPENCODE)_(SERVER_)?PASSWORD$/i.test(key))) process.exit(1)

// Prove the parent and child got the same value without printing it.
const lines = createInterface({ input: process.stdin })
lines.once("line", (value) => {
  if (!/^[0-9a-f]{128}$/.test(value)) process.exit(1)
  if ([...process.argv, ...Object.values(process.env)].some((arg) => arg?.includes(value))) process.exit(1)
  console.log(JSON.stringify({ url: createHmac("sha256", value).update("standalone-lease-v1").digest("hex") }))
})
