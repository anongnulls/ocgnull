// The address bar can select a peer configured by the developer, but cannot supply
// the destination. Frames can receive exported sessions, including source code.
export function comparePeer(configured: string | undefined) {
  if (!configured) return
  const url = URL.parse(configured)
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:")) return
  if (url.username || url.password || url.search || url.hash) return
  if (!url.pathname.endsWith("/")) url.pathname += "/"
  return url
}

export function comparePage(requested: string | null, configured: string | undefined) {
  const peer = comparePeer(configured)
  if (!peer || comparePeer(requested ?? undefined)?.href !== peer.href) return
  return peer
}
