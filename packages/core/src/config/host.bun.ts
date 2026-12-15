export * as ConfigHost from "./host.bun.js"

/**
 * Isolated-profile stub for ocgnull: never reads Windows HKLM Group Policy or macOS
 * libSystem getpwuid MDM preference paths outside $OCGNULL_HOME.
 */
export const windowsDirectory = () => ""
export async function registryConfig(): Promise<string | undefined> {
  return undefined
}
export const userName = () => ""
