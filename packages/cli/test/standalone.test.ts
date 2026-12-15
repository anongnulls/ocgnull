import { expect, test } from "bun:test"
import { Effect } from "effect"
import { createHmac } from "node:crypto"
import path from "node:path"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { Standalone } from "../src/services/standalone"
import { isolatedEnv } from "./fixture/environment"

test("standalone gives each child a fresh credential only on its stdin pipe", async () => {
  const command = [process.execPath, path.join(import.meta.dir, "fixture/standalone-lease.ts")]
  const start = () =>
    Effect.runPromise(
      Standalone.start({ command }).pipe(
        Effect.map(({ auth, url }) => {
          expect(createHmac("sha256", auth.password).update("standalone-lease-v1").digest("hex") === url).toBe(true)
          return url
        }),
        Effect.timeout("5 seconds"),
        Effect.scoped,
      ),
    )
  const original = process.env.OCGNULL_SERVER_PASSWORD
  try {
    process.env.OCGNULL_SERVER_PASSWORD = "ignored"
    expect((await start()) !== (await start())).toBe(true)
  } finally {
    if (original === undefined) delete process.env.OCGNULL_SERVER_PASSWORD
    else process.env.OCGNULL_SERVER_PASSWORD = original
  }
}, 20_000)

test("standalone server exits when its owner is killed", async () => {
  // Windows can hold the server's files briefly after it exits; the fixture retries removal on EBUSY.
  await using root = await tmpdir("ocgnull-cli-standalone-")
  const owner = Bun.spawn([process.execPath, path.join(import.meta.dir, "fixture/standalone-owner.ts")], {
    cwd: path.join(import.meta.dir, ".."),
    env: isolatedEnv(root.path, { OCGNULL_SERVER_USERNAME: "custom", OCGNULL_PASSWORD: "ignored" }),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  })
  let pid = 0
  const deadline = setTimeout(() => owner.kill("SIGKILL"), 30_000)
  try {
    const line = await readLine(owner.stdout, "STANDALONE_READY ")
    const [, rawPID, url, status] = line?.split(" ") ?? []
    pid = Number(rawPID)
    expect(pid).toBeGreaterThan(0)
    expect(url).toStartWith("http://127.0.0.1:")
    expect(status).toBe("200")
    expect(running(pid)).toBe(true)

    owner.kill("SIGKILL")
    await owner.exited

    expect(await waitForExit(pid)).toBe(true)
  } finally {
    clearTimeout(deadline)
    owner.kill("SIGKILL")
    await owner.exited
    if (running(pid)) process.kill(pid, "SIGKILL")
  }
}, 45_000)

async function readLine(stream: ReadableStream<Uint8Array>, prefix: string) {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  const chunks: string[] = []
  while (true) {
    const result = await reader.read()
    if (result.done) break
    chunks.push(decoder.decode(result.value, { stream: true }))
    const output = chunks.join("")
    const line = output.split("\n").find((line) => line.startsWith(prefix))
    if (line && output.includes(line + "\n")) {
      reader.releaseLock()
      return line
    }
  }
  reader.releaseLock()
  return (chunks.join("") + decoder.decode()).split("\n").find((line) => line.startsWith(prefix))
}

// The server is the owner's child, so there is no exit event to await here.
async function waitForExit(pid: number) {
  const deadline = Date.now() + 10_000
  while (running(pid)) {
    if (Date.now() >= deadline) return false
    await Bun.sleep(20)
  }
  return true
}

function running(pid: number) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
