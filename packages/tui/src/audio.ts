import { Audio, type AudioErrorContext, type AudioPlayOptions, type AudioSound } from "@opentui/core"
import { readFile } from "node:fs/promises"

let audio: Audio | null | undefined
const sounds = new Map<string, Promise<AudioSound | null>>()

const BUILTIN_PATTERNS: Record<string, readonly [number, number][]> = {
  "builtin:default": [
    [587, 0.045],
    [740, 0.065],
  ],
  "builtin:question": [
    [523, 0.05],
    [659, 0.07],
  ],
  "builtin:permission": [
    [440, 0.05],
    [554, 0.05],
    [659, 0.07],
  ],
  "builtin:error": [
    [330, 0.07],
    [247, 0.09],
  ],
  "builtin:subagent_done": [
    [523, 0.05],
    [784, 0.08],
  ],
}

function synthesizeBuiltinWav(notes: readonly [number, number][]): Uint8Array {
  const sampleRate = 16000
  const totalSamples = notes.reduce((sum, [, sec]) => sum + Math.round(sec * sampleRate), 0)
  const dataSize = totalSamples * 2
  const buf = new ArrayBuffer(44 + dataSize)
  const view = new DataView(buf)
  const writeStr = (offset: number, value: string) => {
    for (let i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i))
  }
  writeStr(0, "RIFF")
  view.setUint32(4, 36 + dataSize, true)
  writeStr(8, "WAVE")
  writeStr(12, "fmt ")
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  writeStr(36, "data")
  view.setUint32(40, dataSize, true)
  let cursor = 0
  for (const [freq, sec] of notes) {
    const count = Math.round(sec * sampleRate)
    for (let i = 0; i < count; i++) {
      const t = i / sampleRate
      const env = Math.min(1, i / (sampleRate * 0.008)) * Math.exp((-4.5 * i) / count)
      const sample = Math.sin(2 * Math.PI * freq * t) * env * 0.25
      view.setInt16(44 + cursor * 2, Math.max(-32767, Math.min(32767, Math.round(sample * 32767))), true)
      cursor++
    }
  }
  return new Uint8Array(buf)
}

function getAudio() {
  if (audio !== undefined) return audio
  try {
    const next = Audio.create({ autoStart: false })
    next.on("error", (error: Error, context: AudioErrorContext) => {
      console.debug("tui audio error", { error, context })
    })
    audio = next
    return next
  } catch (error) {
    console.debug("failed to create tui audio", { error })
    audio = null
    return null
  }
}

export function loadSoundFile(file: string) {
  const current = getAudio()
  if (!current) return Promise.resolve(null)
  const cached = sounds.get(file)
  if (cached) return cached
  const pattern = BUILTIN_PATTERNS[file]
  const bytesPromise = pattern ? Promise.resolve(synthesizeBuiltinWav(pattern)) : readFile(file)
  const task = bytesPromise
    .then((bytes) => current.loadSound(bytes))
    .catch((error) => {
      console.debug("failed to load tui sound", { file, error })
      return null
    })
  sounds.set(file, task)
  return task
}

export function play(sound: AudioSound, options?: AudioPlayOptions) {
  const current = getAudio()
  if (!current) return null
  if (!current.isStarted() && !current.start()) return null
  return current.play(sound, options)
}

export function dispose() {
  audio?.dispose()
  audio = undefined
  sounds.clear()
}
