// ocgnull: static contributor count only (zero api.github.com fetch from About dialog).
export const FALLBACK_OTHER_CONTRIBUTORS = 935

export function otherContributorCount(_link: string | null) {
  return FALLBACK_OTHER_CONTRIBUTORS
}

export async function loadOtherContributorCount(_fetcher?: typeof fetch) {
  return FALLBACK_OTHER_CONTRIBUTORS
}
