import { expect, test } from "bun:test"
import { Window } from "happy-dom"

const css = await Bun.file(new URL("./index.css", import.meta.url)).text()
const settings = await Bun.file(new URL("./settings/settings.css", import.meta.url)).text()

test("the default theme replaces faded disabled labels with secondary ink", () => {
  const window = new Window()
  const { document } = window
  const getComputedStyle = window.getComputedStyle.bind(window)
  const style = document.createElement("style")
  style.textContent = `
    :root { --v2-text-text-muted: var(--fg-secondary); --v2-text-text-faint: #226699; }
    button { color: #226699; }
    [data-slot="home-project-nav-button"]:disabled { opacity: 0.6; }
    [data-component="button-v2"]:disabled { opacity: 0.5; }
    ${[css, settings].join("\n").replace(/^@import.*$/gm, "")}
  `
  document.head.append(style)
  function render(theme: string, scheme: string) {
    document.documentElement.dataset.theme = theme
    document.documentElement.dataset.colorScheme = scheme
    document.body.innerHTML = `
      <button disabled data-slot="home-project-nav-button">Add project</button>
      <button disabled data-component="button-v2" data-variant="ghost">Reset to defaults</button>
      <button data-component="button-v2" data-variant="ghost">Save</button>
      <button disabled data-component="button-v2" data-variant="submit">Submit</button>
      <div data-component="settings-row" data-disabled>
        <div data-slot="settings-row-description">Requires a timeline</div>
      </div>
    `
    const [add, reset, save, submit] = document.querySelectorAll("button")
    const hint = document.querySelector('[data-slot="settings-row-description"]')!
    return { add, reset, save, submit, hint }
  }

  for (const scheme of ["dark", "light"]) {
    const { add, reset, save, submit, hint } = render("oc-2", scheme)
    const ink = scheme === "dark" ? "#b0b0b0" : "#525252"
    for (const button of [add, reset, submit]) {
      expect(getComputedStyle(button).opacity).toBe("1")
      expect(getComputedStyle(button).color).toBe(ink)
    }
    expect(getComputedStyle(submit).backgroundColor).toBe(scheme === "dark" ? "#0d0d0d" : "#f5f5f5")
    expect(getComputedStyle(hint).color).toBe(ink)
    expect(getComputedStyle(save).color).toBe("#226699")
    const alternate = render("nightowl", scheme)
    expect(getComputedStyle(alternate.add).opacity).toBe("0.6")
    expect(getComputedStyle(alternate.reset).opacity).toBe("0.5")
    expect(getComputedStyle(alternate.reset).color).toBe("#226699")
    expect(getComputedStyle(alternate.hint).color).toBe("#226699")
  }
  window.close()
})
