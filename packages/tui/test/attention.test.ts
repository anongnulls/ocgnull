import { expect, test } from "bun:test"
import { createTuiAttention } from "../src/attention"
import { resolve } from "../src/config"

test("notifications use a session label only when the supplied title is blank", async () => {
  const alerts: { message: string; title?: string }[] = []
  const attention = createTuiAttention({
    config: resolve({ attention: { notifications: true } }, { terminalSuspend: true, environment: {} }),
    renderer: {
      isDestroyed: false,
      on() {},
      off() {},
      triggerNotification(message, title) {
        alerts.push({ message, title })
        return true
      },
    },
  })
  try {
    for (const title of [undefined, "  ", "Fix\nparser"]) {
      await attention.notify({ title, message: "Input needed", notification: { when: "always" } })
    }
    expect(alerts).toEqual([
      { message: "Input needed", title: "Session" },
      { message: "Input needed", title: "Session" },
      { message: "Input needed", title: "Fix parser" },
    ])
  } finally {
    attention.dispose()
  }
})
