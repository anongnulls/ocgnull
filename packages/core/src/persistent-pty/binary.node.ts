export const available = true

export async function resolveBinary() {
  return process.env.OCGNULL_PTY_BIN || "opencode-pty"
}
