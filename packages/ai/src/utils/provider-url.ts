// Infer capabilities from the HTTP endpoint, never from credentials, query strings or path fragments.
export const providerURL = (value: string | undefined) => {
  const url = value && URL.parse(value)
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:")) return { hostname: "", pathname: "" }
  const hostname = url.hostname.endsWith(".") ? url.hostname.slice(0, -1) : url.hostname
  return { hostname, pathname: url.pathname }
}

export const inDomain = (hostname: string, domain: string) => hostname === domain || hostname.endsWith(`.${domain}`)
