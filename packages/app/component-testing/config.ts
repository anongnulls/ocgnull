import { defineConfig, devices } from "@playwright/test"

const port = Number(process.env.PLAYWRIGHT_LAB_PORT ?? 6006)
const baseURL = process.env.PLAYWRIGHT_LAB_URL ?? `http://127.0.0.1:${port}`

// This test suite needs a separately running local component lab.
export function componentConfig(directory: string) {
  const url = new URL(baseURL)
  if (
    url.protocol !== "http:" ||
    !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
    url.username ||
    url.password
  ) {
    throw new Error("PLAYWRIGHT_LAB_URL must point to a local HTTP component lab.")
  }
  return defineConfig({
    testDir: `${directory}/component-tests`,
    outputDir: `${directory}/component-tests/test-results`,
    timeout: 60_000,
    expect: { timeout: 10_000 },
    fullyParallel: true,
    forbidOnly: !!process.env.CI,
    retries: process.env.CI ? 2 : 0,
    workers: Number(process.env.PLAYWRIGHT_WORKERS ?? (process.env.CI ? 4 : 0)) || undefined,
    reporter: [["html", { outputFolder: `${directory}/component-tests/playwright-report`, open: "never" }], ["line"]],
    use: {
      baseURL,
      trace: "on-first-retry",
      screenshot: "only-on-failure",
      // CI retries failures, so the retry records the video; local runs have no retries.
      video: process.env.CI ? "on-first-retry" : "retain-on-failure",
    },
    projects: [{ name: "components", use: { ...devices["Desktop Chrome"] } }],
  })
}
