export * as VideoGenerateTool from "./video-generate.js"

import { createHash, randomUUID } from "node:crypto"
import path from "path"
import { Media, ToolFailure, VideoAspectRatio } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import type { Document, Entry } from "@opencode/schema/config"
import type { VideoID } from "@opencode/schema/generate"
import { Global } from "@opencode/util/global"
import { Cause, Effect, Result, Schema, Scope, Stream } from "effect"
import { toolFailure } from "../runtime.js"
import { Config } from "../../config.js"
import { ConfigEntryObserver } from "../../config/plugin/entry-observer.js"
import { Environment } from "../../environment/index.js"
import {
  bindLocalPath,
  localBinding,
  localStagingPath,
  verifyLocalVersion,
  writeNewLocalStream,
} from "../../environment/local.js"
import { FileAccess } from "../../file-access.js"
import { BlobStore } from "../../blob-store.js"
import { Job } from "../../job.js"
import { Model } from "../../model.js"
import { Permission } from "../../permission.js"
import { Session } from "../../session.js"
import { BackgroundResult } from "../../session/background-result.js"
import { SessionMessage } from "../../session/message.js"
import { SessionSchema } from "../../session/schema.js"
import { VideoGeneration } from "../../video-generation.js"

export const name = "generate_video"
export const MAX_INPUT_BYTES = 100 * 1024 * 1024
/** Bounds in-flight chunk reads to stay under workerd's 8 MiB link waiting limit and 128 MiB DO isolate heap. */
const READ_IN_FLIGHT = 4 * 1024 * 1024
const URL_TYPES: Record<string, string> = {
  mp4: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  m4a: "audio/mp4",
  ogg: "audio/ogg",
  flac: "audio/flac",
}

export const description = [
  "Generates a video from a prompt, optionally starting or ending on given images and guided by reference images, videos or audio.",
  "Only call this when the user asks for a video: videos are slow and expensive.",
  "It runs in the background, and you are notified with every saved file when it finishes. Never poll, sleep, or check for the file while you wait.",
].join("\n")

const source = Schema.String.check(Schema.isMinLength(1))

export const Input = Schema.Struct({
  prompt: Schema.String.check(Schema.isMinLength(1)).annotate({
    description:
      "What happens in the video. Describe the subject, action, camera movement, style and, when sound is on, any dialogue or sound.",
  }),
  start: Schema.optionalKey(source).annotate({
    description:
      "Image the video starts on exactly. A local file path (relative to the session directory or absolute) or an http(s) URL.",
  }),
  end: Schema.optionalKey(source).annotate({
    description: "Image the video ends on exactly. A local file path or an http(s) URL.",
  }),
  references: Schema.optionalKey(Schema.Array(source).check(Schema.isMinLength(1))).annotate({
    description:
      "Images, videos or audio that guide the subject, style, motion or voice without being shown as-is. Local file paths or http(s) URLs.",
  }),
  duration: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))).annotate({
    description: "Length in seconds.",
  }),
  aspect: Schema.optionalKey(Schema.String).annotate({
    description: 'Aspect ratio as "width:height", such as "16:9" or "9:16", or "auto" to follow the start image.',
  }),
  resolution: Schema.optionalKey(Schema.String).annotate({
    description: 'Output resolution, such as "480p", "720p", "1080p" or "4k".',
  }),
  sound: Schema.optionalKey(Schema.Boolean).annotate({
    description: "Whether the video has generated sound. Unset uses the model's default.",
  }),
  model: Schema.optionalKey(Schema.String).annotate({
    description:
      'NEVER set this unless the user explicitly asks for a particular video model. The value is written as "providerID/modelID". Do not guess the ID: look it up with the models tool using type: "video", filtering to your own provider first.',
  }),
  path: Schema.optionalKey(Schema.String).annotate({
    description:
      "Where to save the video, relative to the session directory or absolute, usually ending in .mp4. An existing file is overwritten. Further videos from the same job go next to it with -1, -2, … before the extension. Defaults to a new file in the session's temp folder.",
  }),
})

export const Output = Schema.String

// A crash can leave an unpublished file or a second link to a completed copy.
// The name alone never proves ownership, so report it without touching it.
function stagingAdvice(body: string, paths: Iterable<string> = []) {
  const lines = [body]
  for (const path of paths) {
    if (!body.includes(path))
      lines.push(`Check for a leftover staging file at ${path}. Verify ownership before removing it.`)
  }
  return lines.join("\n")
}

/** The completion notice for a background video job, tagged with its job ID like `<background-result kind="image" id=…>` notices. */
export function notice(input: { id: string; state: string; body: string; staging?: readonly string[] }) {
  return BackgroundResult.render(
    `kind="video" id="${input.id}" state="${input.state}"`,
    stagingAdvice(input.body, input.staging),
  )
}

export interface TrackAuthorization {
  readonly target?: FileAccess.Target
  readonly access: FileAccess.Interface
  readonly permission: Permission.Interface
  readonly context: FileAccess.Invocation
  readonly base: Environment.Place
  readonly authorizedExternal: ReadonlySet<string>
}

// A content match alone permits skipping a copy, never editing an existing file.
// Include the resolved path, parent, link and file identities in an overwrite checkpoint.
function overwriteIdentity(files: Environment.Files, blob: BlobStore.ID, index: number) {
  const local = localBinding(files)
  if (!local?.file?.isFile() || local.file.birthtimeNs <= 0n) return
  const hash = createHash("sha256").update(JSON.stringify([blob, index, local.requested, local.canonical]))
  for (const info of [local.directory ?? local.parent, local.link?.file, local.file]) {
    if (info) hash.update(`:${info.dev}:${info.ino}:${info.birthtimeNs}`)
  }
  return hash.update(`:${local.file.nlink}`).digest("hex")
}

const digest = <E>(stream: Stream.Stream<Uint8Array, E>) =>
  Effect.gen(function* () {
    const hash = createHash("sha256")
    let size = 0
    yield* Stream.runForEach(stream, (chunk) =>
      Effect.sync(() => {
        size += chunk.length
        hash.update(chunk)
      }),
    )
    return { size, hash: hash.digest("hex") }
  })

const verifyCopy = Effect.fnUntraced(function* (
  files: Environment.Files,
  path: string,
  blobs: BlobStore.Interface,
  blob: BlobStore.Info,
  checkpointed: boolean,
) {
  const before = localBinding(files)?.file
  const stat = yield* files.stat(path)
  if (stat.type !== "file" && !(checkpointed && stat.type === "symlink")) return "unknown"
  const size = stat.type === "file" ? stat.size : (yield* files.read(path, { offset: 0, length: 0 })).info.size
  if (size > blob.bytes || (size < blob.bytes && !checkpointed)) return "unknown"
  if (size > 0) {
    const expected = yield* digest(yield* blobs.content(blob.id, { offset: 0, length: size }))
    const actual = yield* digest(Environment.stream(files, path, { bytesToRead: size + 1 }))
    if (expected.size !== size || actual.size !== size || actual.hash !== expected.hash) return "unknown"
  }
  // A descriptor can keep reading the old file after its directory entry moves.
  const after = yield* files.stat(path)
  if (after.type !== stat.type || after.mtimeMs !== stat.mtimeMs || after.size !== stat.size) return "unknown"
  // stat checks the link itself. Also recheck the file the stream actually read.
  yield* verifyLocalVersion(files, before).pipe(
    Effect.mapError(
      () => new Error("Could not verify the video file after reading it. Inspect the destination before retrying."),
    ),
  )
  return size === blob.bytes ? "complete" : "partial"
})

/**
 * Wait for a video the server is generating, then copy each of its videos from the blob store into the workspace, as a
 * background Job that a restarted server can take over from the same recovery record.
 */
export const track = Effect.fnUntraced(function* (input: {
  readonly jobs: Job.Interface
  readonly sessions: Pick<Session.Interface, "synthetic">
  readonly videos: VideoGeneration.Interface
  readonly blobs: BlobStore.Interface
  readonly environment: Environment.Interface
  readonly scope: Scope.Scope
  readonly notificationID: SessionMessage.ID
  readonly sessionID: SessionSchema.ID
  readonly videoID: VideoID
  readonly path: string
  readonly title?: string
  readonly authorization?: TrackAuthorization
  readonly overwrites?: readonly string[]
  readonly staging?: readonly string[]
}) {
  const staging = new Set(input.staging)
  const warnings: string[] = []
  const report = (text: string) => stagingAdvice([text, ...warnings].join("\n"), staging)
  const auth = input.authorization
  const cwd = auth ? yield* Environment.CurrentWorkingDirectory : undefined
  const run = Effect.gen(function* () {
    const job = yield* input.videos.wait(input.videoID)
    if (job.status === "error") return yield* Effect.fail(new Error(job.error))
    // The copy is a workspace write, streamed so a video is never held in memory.
    const files: string[] = []
    const errors: string[] = []
    yield* Effect.forEach(job.blobs, (blob, index) =>
      Effect.gen(function* () {
        const file = VideoGeneration.videoPath(input.path, index)
        const approved = index === 0 ? auth?.target : undefined
        const saved = auth
          ? (approved ?? (yield* auth.access.resolve({ path: file, base: auth.base, kind: "file" })))
          : undefined
        if (auth && saved) {
          const external = FileAccess.externalDirectoryRequest([saved])
          if (external) {
            yield* external.resources.every((resource) => auth.authorizedExternal.has(resource))
              ? auth.permission.assertNotDenied({
                  action: "external_directory",
                  resources: external.resources,
                  ...Permission.invocation(auth.context),
                })
              : auth.access.authorizeExternal([saved], auth.context)
          }
        }
        const path = saved?.absolute ?? file
        const temporary =
          !saved && input.environment.local ? yield* bindLocalPath(input.environment.files, path) : undefined
        const destination = saved?.environment.files ?? temporary?.files ?? input.environment.files
        const replaces = !approved && (yield* FileAccess.wouldReplace(destination, path))
        const local = localBinding(destination)
        const identity = overwriteIdentity(destination, blob.id, index)
        if (temporary && temporary.canonical !== path) {
          return yield* Effect.fail(new Error(`Refusing to redirect temporary video output ${path}.`))
        }
        // On restart, skip only byte-for-byte completed copies. To retry a partial
        // in-place overwrite, also require the original identity and fresh approval.
        if (replaces && !auth?.target) {
          if (auth && saved) {
            yield* auth.permission.assert({
              action: "read",
              resources: FileAccess.resources(saved),
              save: [FileAccess.always(saved)],
              ...Permission.invocation(auth.context),
            })
          }
          const checkpointed = !!(auth && identity && input.overwrites?.includes(identity))
          const state = yield* verifyCopy(destination, path, input.blobs, blob, checkpointed)
          if (state === "complete") return path
          if (state !== "partial" || !local?.file) {
            return yield* Effect.fail(new Error(`Refusing to overwrite ${path}.`))
          }
          local.expectedWrite = local.file
        }
        if (auth && saved) {
          const request = {
            action: "edit",
            resources: FileAccess.resources(saved),
            ...Permission.invocation(auth.context),
          }
          yield* replaces || (!approved && FileAccess.canonical(saved) !== path)
            ? auth.permission.assert({ ...request, save: [FileAccess.always(saved)] })
            : auth.permission.assertNotDenied(request)
        }
        const content = yield* input.blobs.content(blob.id)
        if (local && !local.file) {
          const id = randomUUID()
          const stage = localStagingPath(local.canonical, id)
          const checkpoint = () =>
            input.jobs.checkpointVideoCopy(input.videoID, input.notificationID, { staging: [...staging] })
          staging.add(stage)
          yield* checkpoint()
          let cleanupFailed = false
          yield* writeNewLocalStream(path, content, local, {
            id,
            onWarning: (message) => {
              cleanupFailed = true
              warnings.push(message)
            },
            onUnverified: (message) => warnings.push(message),
          })
          if (!cleanupFailed) {
            staging.delete(stage)
            // Publication succeeded even if the registry is already settling.
            yield* checkpoint().pipe(Effect.ignore)
          }
        } else {
          if (identity)
            yield* input.jobs.checkpointVideoCopy(input.videoID, input.notificationID, { overwrite: identity })
          yield* destination.write(path, new Uint8Array())
          yield* content.pipe(Stream.runForEach((chunk) => destination.append(path, chunk)))
        }
        return path
      }).pipe(
        // Permission.assert tunnels a no-feedback decline as a defect for foreground
        // tools. This background job can finish its other copies independently.
        Effect.catchCauseFilter(
          (cause) => {
            const [reason] = cause.reasons
            return cause.reasons.length === 1 &&
              Cause.isDieReason(reason) &&
              reason.defect instanceof Permission.DeclinedError
              ? Result.succeed(reason.defect)
              : Result.fail(cause)
          },
          () => Effect.fail(new Error("Permission declined")),
        ),
        Effect.match({
          onSuccess: (path) => files.push(path),
          onFailure: (error) => errors.push(`${VideoGeneration.videoPath(input.path, index)}: ${error.message}`),
        }),
      ),
    )
    const saved =
      files.length === 1 ? `Saved video: ${files[0]}.` : `Saved ${files.length} videos: ${files.join(", ")}.`
    if (errors.length) {
      const progress = files.length ? ` ${saved}` : ""
      return yield* Effect.fail(
        new Error(`${errors.join("\n")}${progress} The generated videos remain in the blob store.`),
      )
    }
    return `Video request finished. ${saved}`
  }).pipe(
    // The job keeps this text, so a restart can still deliver the outcome.
    Effect.map(report),
    Effect.mapError((error) => new Error(report(`Video request failed for ${input.path}: ${error.message}`))),
  )
  yield* input.jobs.start({
    id: input.videoID,
    notificationID: input.notificationID,
    type: name,
    title: input.title ?? input.path,
    metadata: { sessionID: input.sessionID, path: input.path },
    recovery: {
      kind: "video",
      sessionID: input.sessionID,
      path: input.path,
      videoID: input.videoID,
      ...(input.overwrites ? { overwrites: input.overwrites } : {}),
      ...(input.staging ? { staging: input.staging } : {}),
      ...(auth
        ? {
            target: {
              base: auth.base,
              ...(cwd ? { cwd: { absolute: cwd.absolute, environment: { id: cwd.environment.id } } } : {}),
              agent: auth.context.agent,
              messageID: auth.context.messageID,
              callID: auth.context.id,
              authorizedExternal: [...auth.authorizedExternal],
            },
          }
        : {}),
    },
    background: true,
    run,
    cancel: input.videos.cancel(input.videoID).pipe(Effect.ignore),
  })
  yield* Effect.gen(function* () {
    const info = (yield* input.jobs.wait({ id: input.videoID })).info
    if (!info || info.status === "running") return
    yield* input.sessions.synthetic({
      id: input.notificationID,
      sessionID: input.sessionID,
      description: "Video generation",
      text: notice({
        id: input.videoID,
        state: info.status,
        staging: [...staging],
        body:
          info.status === "completed"
            ? (info.output ?? "")
            : info.status === "error"
              ? (info.error ?? `Video request failed for ${input.path}.`)
              : `Video request for ${input.path} was cancelled.`,
      }),
      metadata: { source: name, jobID: input.videoID, state: info.status, path: input.path },
    })
    yield* input.jobs.completeBackground(input.notificationID)
  }).pipe(Effect.forkIn(input.scope, { startImmediately: true }))
})

export const Plugin = {
  id: "opencode.tool.video-generate",
  effect: Effect.fn("VideoGenerateTool.Plugin")(function* (ctx: Context) {
    const access = yield* FileAccess.Service
    const environment = yield* Environment.Service
    const videos = yield* VideoGeneration.Service
    const blobs = yield* BlobStore.Service
    const global = yield* Global.Service
    const jobs = yield* Job.Service
    const scope = yield* Scope.Scope
    const sessions = yield* Session.Service
    const models = yield* Model.Service
    const permission = yield* Permission.Service
    const config = yield* Config.Service

    const resolveModel = Effect.fn("VideoGenerateTool.resolveModel")(function* (
      input: string | undefined,
      sessionID: SessionSchema.ID,
    ) {
      const available = yield* models.available(["video"])
      if (!input) {
        // A configured default that isn't available falls back to the automatic pick.
        const configured = configuredModel(yield* config.entries())
        const providerID = (yield* ctx.session.get({ sessionID })).model?.providerID
        const model =
          (configured &&
            available.find((model) => model.providerID === configured.providerID && model.id === configured.model)) ??
          available.find((model) => model.providerID === providerID) ??
          available[0]
        if (!model) return yield* new ToolFailure({ message: "No video model is available." })
        return model
      }
      const ref = yield* Effect.try({
        try: () => Model.Ref.parse(input),
        catch: () => new ToolFailure({ message: `Invalid model "${input}". Use "providerID/modelID".` }),
      })
      const model = available.find((model) => model.providerID === ref.providerID && model.id === ref.id)
      if (model === undefined)
        return yield* new ToolFailure({
          message: `Model "${ref.providerID}/${ref.id}" is not an available video model. Use the models tool with type: "video" to see what is available.`,
        })
      return model
    })

    // URLs go to the provider as they are, which most video APIs prefer; local files are read and sent inline.
    const readMedia = Effect.fn("VideoGenerateTool.readMedia")(function* (
      value: string,
      context: FileAccess.Invocation,
      kinds: readonly Media.Kind[],
    ) {
      const asset = /^https?:\/\//i.test(value)
        ? yield* Effect.gen(function* () {
            // The provider fetches the URL, but the agent chose it, so the webfetch rule still applies.
            yield* permission.assert({
              action: "webfetch",
              resources: [value],
              save: Permission.site(value),
              metadata: { url: value },
              ...Permission.invocation(context),
            })
            return Media.url(value, { mediaType: urlType(value) })
          })
        : yield* Effect.gen(function* () {
            const target = yield* access.authorizeRead(value, context)
            const bytes = yield* readMediaBytes(target.environment.files, target.absolute, value)
            const mime = Media.detectMediaType(bytes)
            if (mime === undefined)
              return yield* new ToolFailure({ message: `${value} is not a supported image, video or audio file.` })
            return Media.bytes(bytes, mime)
          })
      // A URL without a known extension has no type yet; the provider checks it.
      if (asset.kind !== "other" && !kinds.includes(asset.kind))
        return yield* new ToolFailure({
          message: `${value} must be ${kinds.join(", ").replace(/, (\w+)$/, " or $1")}.`,
        })
      return asset
    })

    // Frames are images; `Media.image` keeps a URL whose type it can't tell for the provider to check.
    const readFrame = (value: string, context: FileAccess.Invocation) =>
      readMedia(value, context, ["image"]).pipe(
        Effect.flatMap((asset) =>
          Effect.try({
            try: () => Media.image(asset),
            catch: () => new ToolFailure({ message: `${value} must be image.` }),
          }),
        ),
      )

    // On by default, like image generation: `experimental.video_generate: false` is honored, but permissions are the
    // supported way to turn it off. Internal plugins are not re-run on config changes, so reload the tool transform instead.
    const loaded = yield* ConfigEntryObserver.observe(config, ctx.event, ctx.tool.reload(), videoGenerate)

    // Registered only while a video model is available, re-evaluated whenever the catalog changes.
    const wanted = models.available(["video"]).pipe(Effect.map((available) => available.length > 0))
    let enabled = false
    const refresh = wanted.pipe(
      Effect.flatMap((next) => {
        if (next === enabled) return Effect.void
        enabled = next
        return ctx.tool.reload()
      }),
    )
    yield* ctx.event.subscribe({ types: ["model.updated"] }).pipe(
      Stream.runForEach(() => refresh),
      Effect.forkScoped({ startImmediately: true }),
    )
    enabled = yield* wanted

    yield* ctx.tool
      .transform((editor) => {
        if (!enabled || videoGenerate(loaded.entries) === false) return
        editor.add({
          name,
          options: { codemode: true },
          description,
          input: Input,
          output: Output,
          execute: (input, context) =>
            Effect.gen(function* () {
              const model = yield* resolveModel(input.model, context.sessionID)
              const ref = `${model.providerID}/${model.id}`
              if (input.aspect !== undefined && !Schema.is(VideoAspectRatio)(input.aspect))
                return yield* new ToolFailure({
                  message: `Invalid aspect "${input.aspect}". Use "width:height", such as "16:9", or "auto".`,
                })
              const aspect = input.aspect
              const target = input.path ? yield* access.resolve({ path: input.path, kind: "file" }) : undefined
              const base = target ? FileAccess.parent(target) : undefined
              const sibling =
                target && base
                  ? yield* access.resolve({
                      path: VideoGeneration.videoPath(target.absolute, 1),
                      base,
                      kind: "file",
                    })
                  : undefined

              yield* permission.assert({
                action: name,
                resources: [ref],
                save: ["*"],
                metadata: { ...input, model: ref },
                ...Permission.invocation(context),
              })
              if (target && sibling) {
                yield* access.authorizeExternal([target, sibling], context)
                // Only the primary output is guaranteed. Check its binding before
                // submitting the paid request, leaving optional outputs to the worker.
                const local = localBinding(target.environment.files)
                if (local?.hasFileAncestor) {
                  return yield* new ToolFailure({
                    message: `A file blocks the output directory for ${target.absolute}. Choose another directory.`,
                  })
                }
                if (local?.link && !local.file) {
                  return yield* new ToolFailure({
                    message: `The video output ${target.absolute} is a dangling symlink. Use a direct file path to create a new video.`,
                  })
                }
                if (local?.file && !local.file.isFile()) {
                  return yield* new ToolFailure({
                    message: `The video output ${target.absolute} must be a regular file or a new file path.`,
                  })
                }
                yield* permission.assert({
                  action: "edit",
                  resources: FileAccess.resources(target),
                  save: [FileAccess.always(target)],
                  ...Permission.invocation(context),
                })
              }
              const start = input.start ? yield* readFrame(input.start, context) : undefined
              const end = input.end ? yield* readFrame(input.end, context) : undefined
              const references = input.references
                ? yield* Effect.forEach(input.references, (reference) =>
                    readMedia(reference, context, ["image", "video", "audio"]),
                  )
                : undefined

              // Submitting runs in the foreground so a rejected request fails the call; the wait runs as a job.
              const started = yield* videos.start(
                {
                  model: Model.Ref.make({ providerID: model.providerID, id: model.id }),
                  prompt: input.prompt,
                  start,
                  end,
                  references,
                  duration: input.duration,
                  aspect,
                  resolution: input.resolution,
                  sound: input.sound,
                },
                {
                  location: (yield* sessions.get(context.sessionID)).location,
                  sessionID: context.sessionID,
                  ...(target ? { name: target.environment.path.basename(target.absolute) } : {}),
                },
              )
              const id = started.id
              const file = target?.absolute ?? path.join(global.tmp, "videos", context.sessionID, `${id}.mp4`)
              yield* track({
                jobs,
                sessions,
                videos,
                blobs,
                environment: target?.environment ?? environment,
                scope,
                notificationID: SessionMessage.ID.create(),
                sessionID: context.sessionID,
                videoID: id,
                path: file,
                title: input.prompt,
                ...(target && sibling && base
                  ? {
                      authorization: {
                        target,
                        access,
                        permission,
                        context,
                        base,
                        authorizedExternal: new Set(FileAccess.externalDirectoryRequest([target, sibling])?.resources),
                      },
                    }
                  : {}),
              })
              return {
                output: [
                  // The model is named only when the tool picked it.
                  `Video job ${id} started in the background${input.model ? "" : ` with ${ref}`}. It will be saved to ${file}; if the model returns more than one video, the others are saved next to it with -1, -2, … added to the name.`,
                  "You will be notified automatically when it finishes or fails. Videos usually take a few minutes.",
                  "DO NOT sleep, poll, check whether the file exists, or request the same video again while it runs.",
                  "Work on other tasks, or briefly tell the user what you started and end your response.",
                ].join("\n"),
                metadata: { path: file, model: ref, jobID: id },
              }
            }).pipe(Effect.mapError(toolFailure("Unable to generate video"))),
        })
      })
      .pipe(Effect.orDie)
  }),
}

// Stream local media inputs in bounded chunks into a single pre-sized buffer so large files over remote machine links
// never materialize a whole-file base64 JSON message on the heap.
const readMediaBytes = Effect.fn("VideoGenerateTool.readMediaBytes")(function* (
  files: Environment.Files,
  absolute: string,
  value: string,
) {
  const info = yield* files
    .stat(absolute)
    .pipe(Effect.catchTag("Environment.NotFound", () => new ToolFailure({ message: `File not found: ${value}` })))
  const tooLarge = () => new ToolFailure({ message: `${value} is larger than 100 MiB.` })
  if (info.type !== "symlink" && info.size > MAX_INPUT_BYTES) return yield* tooLarge()
  const state: { buffer?: Uint8Array; knownSize: number; written: number } = {
    knownSize: info.type === "symlink" ? 0 : info.size,
    written: 0,
  }
  yield* Environment.readAhead(
    { offset: 0, bytesToRead: MAX_INPUT_BYTES + 1 },
    (offset, length) =>
      files.read(absolute, { offset, length }).pipe(
        Effect.catchTag("Environment.NotFound", () => new ToolFailure({ message: `File not found: ${value}` })),
        Effect.flatMap((result) => {
          if (result.info.size > MAX_INPUT_BYTES) return Effect.fail(tooLarge())
          state.knownSize = result.info.size
          return Effect.succeed(result.bytes)
        }),
      ),
    READ_IN_FLIGHT,
  ).pipe(
    Stream.runForEach((chunk) => {
      const next = state.written + chunk.byteLength
      if (next > MAX_INPUT_BYTES) return Effect.fail(tooLarge())
      if (state.buffer === undefined)
        state.buffer = new Uint8Array(Math.min(MAX_INPUT_BYTES, Math.max(state.knownSize, next)))
      if (next > state.buffer.byteLength) {
        const grown = new Uint8Array(
          Math.min(MAX_INPUT_BYTES, Math.max(state.knownSize, next, state.buffer.byteLength * 2)),
        )
        grown.set(state.buffer.subarray(0, state.written), 0)
        state.buffer = grown
      }
      state.buffer.set(chunk, state.written)
      state.written = next
      return Effect.void
    }),
  )
  if (state.buffer === undefined) return new Uint8Array(0)
  return state.written === state.buffer.byteLength ? state.buffer : state.buffer.slice(0, state.written)
})

// Read per field so a later config that sets other experimental options doesn't hide this one.
function videoGenerate(entries: readonly Entry[]) {
  return entries.findLast(
    (entry): entry is Document => entry.type === "document" && entry.info.experimental?.video_generate !== undefined,
  )?.info.experimental?.video_generate
}

function configuredModel(entries: readonly Entry[]) {
  const value = videoGenerate(entries)
  return typeof value === "object" ? value.model : undefined
}

function urlType(url: string) {
  const extension = /\.([a-z0-9]+)(?:[?#]|$)/i.exec(url)?.[1]?.toLowerCase()
  return extension === undefined ? undefined : URL_TYPES[extension]
}
