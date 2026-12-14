export const SOUND_OPTIONS = [
  { id: "alert-01", label: "sound.option.alert01" },
  { id: "alert-02", label: "sound.option.alert02" },
  { id: "alert-03", label: "sound.option.alert03" },
  { id: "alert-04", label: "sound.option.alert04" },
  { id: "alert-05", label: "sound.option.alert05" },
  { id: "alert-06", label: "sound.option.alert06" },
  { id: "alert-07", label: "sound.option.alert07" },
  { id: "alert-08", label: "sound.option.alert08" },
  { id: "alert-09", label: "sound.option.alert09" },
  { id: "alert-10", label: "sound.option.alert10" },
  { id: "bip-bop-01", label: "sound.option.bipbop01" },
  { id: "bip-bop-02", label: "sound.option.bipbop02" },
  { id: "bip-bop-03", label: "sound.option.bipbop03" },
  { id: "bip-bop-04", label: "sound.option.bipbop04" },
  { id: "bip-bop-05", label: "sound.option.bipbop05" },
  { id: "bip-bop-06", label: "sound.option.bipbop06" },
  { id: "bip-bop-07", label: "sound.option.bipbop07" },
  { id: "bip-bop-08", label: "sound.option.bipbop08" },
  { id: "bip-bop-09", label: "sound.option.bipbop09" },
  { id: "bip-bop-10", label: "sound.option.bipbop10" },
  { id: "staplebops-01", label: "sound.option.staplebops01" },
  { id: "staplebops-02", label: "sound.option.staplebops02" },
  { id: "staplebops-03", label: "sound.option.staplebops03" },
  { id: "staplebops-04", label: "sound.option.staplebops04" },
  { id: "staplebops-05", label: "sound.option.staplebops05" },
  { id: "staplebops-06", label: "sound.option.staplebops06" },
  { id: "staplebops-07", label: "sound.option.staplebops07" },
  { id: "nope-01", label: "sound.option.nope01" },
  { id: "nope-02", label: "sound.option.nope02" },
  { id: "nope-03", label: "sound.option.nope03" },
  { id: "nope-04", label: "sound.option.nope04" },
  { id: "nope-05", label: "sound.option.nope05" },
  { id: "nope-06", label: "sound.option.nope06" },
  { id: "nope-07", label: "sound.option.nope07" },
  { id: "nope-08", label: "sound.option.nope08" },
  { id: "nope-09", label: "sound.option.nope09" },
  { id: "nope-10", label: "sound.option.nope10" },
  { id: "nope-11", label: "sound.option.nope11" },
  { id: "nope-12", label: "sound.option.nope12" },
  { id: "yup-01", label: "sound.option.yup01" },
  { id: "yup-02", label: "sound.option.yup02" },
  { id: "yup-03", label: "sound.option.yup03" },
  { id: "yup-04", label: "sound.option.yup04" },
  { id: "yup-05", label: "sound.option.yup05" },
  { id: "yup-06", label: "sound.option.yup06" },
] as const

type SoundOption = (typeof SOUND_OPTIONS)[number]
type SoundID = SoundOption["id"]

const VALID_IDS = new Set<string>(SOUND_OPTIONS.map((item) => item.id))
const cache = new Map<SoundID, string>()

function tonePattern(id: SoundID): readonly [number, number][] {
  const match = /^(alert|bip-bop|staplebops|nope|yup)-(\d+)$/.exec(id)
  const family = match?.[1] ?? "bip-bop"
  const idx = Number.parseInt(match?.[2] ?? "1", 10) - 1
  const shift = 1 + idx * 0.035
  switch (family) {
    case "alert":
      return [
        [660 * shift, 0.06],
        [880 * shift, 0.08],
      ]
    case "staplebops":
      return [
        [440 * shift, 0.05],
        [554 * shift, 0.05],
        [659 * shift, 0.07],
      ]
    case "nope":
      return [
        [330 * shift, 0.07],
        [247 * shift, 0.09],
      ]
    case "yup":
      return [
        [523 * shift, 0.05],
        [784 * shift, 0.09],
      ]
    default:
      return [
        [587 * shift, 0.045],
        [740 * shift, 0.065],
      ]
  }
}

function synthesizeWavDataUri(id: SoundID): string {
  const cached = cache.get(id)
  if (cached) return cached
  const sampleRate = 16000
  const notes = tonePattern(id)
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
  const bytes = new Uint8Array(buf)
  let binary = ""
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!)
  const uri = `data:audio/wav;base64,${btoa(binary)}`
  cache.set(id, uri)
  return uri
}

function soundSrc(id: string | undefined) {
  if (!id || !VALID_IDS.has(id)) return Promise.resolve(undefined)
  return Promise.resolve(synthesizeWavDataUri(id as SoundID))
}

export function playSound(src: string | undefined) {
  if (typeof Audio === "undefined") return
  if (!src) return
  const audio = new Audio(src)
  audio.play().catch(() => undefined)
  return () => {
    audio.pause()
    audio.currentTime = 0
  }
}

export function playSoundById(id: string | undefined) {
  return soundSrc(id).then((src) => playSound(src))
}
