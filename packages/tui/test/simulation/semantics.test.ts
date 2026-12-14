import { expect, test } from "bun:test"
import { BoxRenderable } from "@opentui/core"
import { createTestRenderer } from "@opentui/core/testing"
import { Frontend } from "@opencode/protocol/simulation"
import { Schema } from "effect"
import { SimulationSemantics } from "../../src/simulation/semantics"

test("shares lazy semantic annotations with the renderer using the simulation protocol", async () => {
  const { renderer } = await createTestRenderer({ width: 40, height: 10 })
  try {
    const renderable = new BoxRenderable(renderer, { id: "permission" })
    renderer.root.add(renderable)
    let selected = false
    SimulationSemantics.bind(() => ({ role: "option", selected }))(renderable)
    const key = Symbol.for("opencode.simulation.semantics")
    const read = Object.getOwnPropertyDescriptor(renderable, key)?.value
    expect(read).toBeFunction()
    expect(read()).toEqual({ role: "option", selected: false })
    selected = true
    expect(read()).toEqual({ role: "option", selected: true })
    expect(Schema.is(Frontend.SemanticNode)({ id: renderable.id, element: renderable.num, ...read() })).toBeTrue()
  } finally {
    renderer.destroy()
  }
})
