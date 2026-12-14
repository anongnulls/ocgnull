// ocgnull builds are strictly offline and never download remote ripgrep binaries.
// Use a locally installed `rg` on PATH instead.
export async function resolveRipgrep(_target: {
  readonly os: string
  readonly arch: string
  readonly abi?: "musl"
}): Promise<{ path: string; sha256: string } | undefined> {
  return undefined
}
