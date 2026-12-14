import { describe, expect, test } from "bun:test"
import { OauthCallbackPage } from "../src/oauth/page"

describe("OauthCallbackPage", () => {
  test("renders a neutral page when sign-in is cancelled", () => {
    const html = OauthCallbackPage.cancelled({ provider: "Poe" })

    expect(html).toContain("Authorization cancelled")
    expect(html).toContain("You didn't connect to Poe.")
    expect(html).toContain('data-status="cancelled"')
    expect(html).not.toContain("Authorization failed")
    expect(html).not.toContain("<script>")
  })

  test("all states use a local, adaptive callback page", () => {
    const pages = [
      OauthCallbackPage.bootstrap({ tokenPath: "/finish" }),
      OauthCallbackPage.success({ provider: "Example", autoClose: false }),
      OauthCallbackPage.error("Sign-in expired"),
      OauthCallbackPage.cancelled(),
    ]
    for (const html of pages) {
      expect(html).toContain('data-palette="oc-2"')
      expect(html).toContain("prefers-color-scheme: dark")
      expect(html).toContain("--oc-bg: #ffffff;")
      expect(html).toContain("--oc-bg: #000000;")
      expect(html).not.toMatch(/wordmark|box-shadow|border:\s*[1-9]|<link|@import|<script src=/i)
      for (const [, r, g, b] of html.matchAll(/#([a-f0-9]{2})([a-f0-9]{2})([a-f0-9]{2})/gi)) {
        expect([g, b]).toEqual([r, r])
      }
    }
    expect(pages[1]).toContain("Connected to Example.")
    expect(pages[1]).not.toContain("window.close()")
    expect(pages[2]).toContain("Sign-in expired")
  })

  test("escapes bootstrap options embedded in the inline script", () => {
    const html = OauthCallbackPage.bootstrap({
      provider: `xAI</script><script>alert("provider")</script>`,
      tokenPath: `/token</script><script>alert("path")</script>`,
    })

    expect(html.match(/<\/script>/g)).toHaveLength(1)
    expect(html).toContain(`xAI\\u003c/script>\\u003cscript>alert(\\\"provider\\\")\\u003c/script>`)
    expect(html).toContain(`/token\\u003c/script>\\u003cscript>alert(\\\"path\\\")\\u003c/script>`)
  })
})
