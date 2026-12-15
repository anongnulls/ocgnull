import { Schema } from "effect"

export const RendererMemory = Schema.Struct({
  jsHeap: Schema.NullOr(Schema.Struct({ used: Schema.Number, total: Schema.Number, limit: Schema.Number })),
  domElements: Schema.Number,
})

export type RendererRecord = {
  id: number
  pid: number
  type: string
  sample?: typeof RendererMemory.Type
  error?: string
}

type ProcessMetric = {
  pid: number
  type: string
  memory: { workingSetSize: number; privateBytes?: number }
}

export function memoryRecord<T extends ProcessMetric>(
  metrics: readonly T[],
  renderers: readonly RendererRecord[],
  preciseJsHeap: boolean,
) {
  return {
    timestamp: new Date().toISOString(),
    mainPid: process.pid,
    nativeMemoryUnit: "KiB",
    jsHeapUnit: "bytes",
    preciseJsHeap,
    processes: metrics.map((metric) => ({
      type: metric.type,
      pid: metric.pid,
      workingSetSize: metric.memory.workingSetSize,
      // Some platforms omit private bytes. Null means unavailable.
      privateBytes: metric.memory.privateBytes ?? null,
    })),
    renderers: renderers.map((renderer) => ({
      ...renderer,
      nativeMemory: metrics.find((metric) => metric.pid === renderer.pid)?.memory ?? null,
    })),
  }
}
