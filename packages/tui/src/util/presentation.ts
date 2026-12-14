import { stripVTControlCharacters } from "node:util"

const reset = "\x1b[0m"
const bold = "\x1b[1m"
const dim = "\x1b[90m"

export type SessionEpilogue = { readonly title: string; readonly sessionID?: string }

// The terminal defaults have already been restored when this summary is printed.
export function epilogue(input: {
  readonly session?: SessionEpilogue
  readonly updatedVersion?: string
  readonly monochrome?: "light" | "dark"
}) {
  if (!input.session && !input.updatedVersion) return
  const dark = input.monochrome === "dark"
  const ground = dark ? 0 : 255
  const paint = (ink: number) => `\x1b[38;2;${ink};${ink};${ink};48;2;${ground};${ground};${ground}m`
  const label = input.monochrome ? paint(dark ? 176 : 82) : dim
  const value = input.monochrome ? bold + paint(dark ? 255 : 0) : bold
  const indent = input.monochrome ? `${label}  ` : `  ${label}`
  const clean = (text: string) => (input.monochrome ? stripVTControlCharacters(text) : text)
  const row = (key: string, text: string) => `${indent}${key.padEnd(10, " ")}${reset}${value}${clean(text)}${reset}`
  return [
    "",
    ...(input.updatedVersion
      ? [`${indent}Run ${reset}${value}ocgnull${reset}${label} to use ${reset}${value}${clean(input.updatedVersion)}${reset}`, ""]
      : []),
    ...(input.session
      ? [row("Session", input.session.title), row("Continue", `ocgnull -s ${input.session.sessionID}`), ""]
      : []),
  ].join("\n")
}
