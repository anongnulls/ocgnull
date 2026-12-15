import type { HttpRecorder } from "@opencode/http-recorder"
import { Effect } from "effect"
import { Media } from "../../src/effect.js"

// Minimal synthetic silent MPEG-1 Layer III frame bytes generated deterministically in memory
// (no checked-in audio binary assets). Contains 0xff frame-sync bytes so redactAudio detects binary bodies.
const syntheticMp3 = (tag: number) => {
  const bytes = new Uint8Array(64)
  bytes[0] = 0xff
  bytes[1] = 0xfb
  bytes[2] = 0x90
  bytes[3] = tag & 0xff
  return Effect.succeed(Media.bytes(bytes, "audio/mpeg"))
}

/** Synthetic audio fixture for recorded transcription replay tests. */
export const audio = syntheticMp3(0x01)

/** Synthetic multi-turn audio fixture for recorded transcription replay tests. */
export const dialog = syntheticMp3(0x02)

/** Providers disagree on "OpenCode" versus "Open Code" and on the final punctuation. */
export const TRANSCRIPT = /^hello,? from open ?code[.!]?$/i

/**
 * Request bodies are snapshotted as text, so the audio would be stored as mangled UTF-8. Replace it with a marker and
 * pin the random multipart boundary, which keeps the remaining form fields and query checked on replay.
 */
const redactAudio = (body: string) => {
  const boundary = /^--(\S+)\r\n/.exec(body)?.[1]
  if (boundary === undefined) return body.includes("\uFFFD") ? "[audio]" : body
  return body
    .replaceAll(boundary, "BOUNDARY")
    .replace(/(filename="[^"]*"\r\nContent-Type: [^\r]*\r\n\r\n)[\s\S]*?(\r\n--BOUNDARY)/, "$1[audio]$2")
}

const contentType = (snapshot: HttpRecorder.RequestSnapshot) =>
  snapshot.headers["content-type"]?.replace(/boundary=.*/, "")

export const audioRecording: HttpRecorder.RecorderOptions = {
  redact: { body: redactAudio },
  match: (incoming, recorded) =>
    incoming.method === recorded.method &&
    incoming.url === recorded.url &&
    contentType(incoming) === contentType(recorded) &&
    incoming.body === recorded.body,
}
