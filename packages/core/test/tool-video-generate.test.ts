import { describe, expect, spyOn } from "bun:test"
import fs from "fs/promises"
import path from "path"
import type { Media } from "@opencode/ai/effect"
import { BlobStore } from "@opencode/core/blob-store"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { Environment } from "@opencode/core/environment/index"
import { FileAccess } from "@opencode/core/file-access"
import { Generate } from "@opencode/core/generate"
import { Job } from "@opencode/core/job"
import { Location } from "@opencode/core/location"
import { AbsolutePath } from "@opencode/core/schema"
import { Machines } from "@opencode/core/machine/machines"
import { Model } from "@opencode/core/model"
import { Permission } from "@opencode/core/permission"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { Provider } from "@opencode/core/provider"
import { Session } from "@opencode/core/session"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionEvent } from "@opencode/core/session/event"
import { Tool } from "@opencode/core/tool"
import { OpenCodeTools } from "@opencode/core/tool/plugin/opencode"
import { ClassifyTool } from "@opencode/core/tool/plugin/classify"
import { VideoGenerateTool } from "@opencode/core/tool/plugin/video-generate"
import { VideoGeneration } from "@opencode/core/video-generation"
import { Document, Event, Info } from "@opencode/schema/config"
import { ConfigExperimental } from "@opencode/schema/config/experimental"
import { type DecisionRequest, VideoID } from "@opencode/schema/generate"
import { Deferred, Effect, Layer, Schedule, Stream } from "effect"
import { makeWorker } from "./fixture/machine-worker"
import { advance } from "./lib/clock"
import { testEffect } from "./lib/effect"
import { permissionLayer } from "./lib/permission"
import { executeTool, toolIdentity } from "./lib/tool"
import { makePluginTestLayer } from "./plugin/fixture"

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="
const MP4 = Uint8Array.from([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 0, 0])

const fixture = {
  starts: [] as Generate.VideoInput[],
  decisions: [] as DecisionRequest[],
  reads: [] as { model: Model.Ref; id: string }[],
  assertions: [] as Permission.AssertInput[],
  denyAction: undefined as string | undefined,
  readOutcome: undefined as "decline" | "interrupt" | "defect" | undefined,
  denyResource: undefined as RegExp | undefined,
  /** How many videos a finished job returns. */
  videos: 1,
}

const it = testEffect(
  makePluginTestLayer(
    permissionLayer({
      assertNotDenied: (input) =>
        fixture.denyResource && input.resources.some((resource) => fixture.denyResource?.test(resource))
          ? Effect.fail(
              new Permission.BlockedError({ rules: [], permission: input.action, resources: input.resources }),
            )
          : Effect.void,
      assert: (input) => {
        fixture.assertions.push(input)
        if (input.action === "read") {
          if (fixture.readOutcome === "decline") return Effect.die(new Permission.DeclinedError())
          if (fixture.readOutcome === "interrupt") return Effect.interrupt
          if (fixture.readOutcome === "defect") return Effect.die(new Error("Unexpected read defect"))
        }
        return fixture.denyAction === input.action ||
          (fixture.denyResource && input.resources.some((r) => fixture.denyResource?.test(r)))
          ? Effect.fail(
              new Permission.BlockedError({ rules: [], permission: input.action, resources: input.resources }),
            )
          : Effect.void
      },
    }),
    Layer.succeed(
      Generate.Service,
      Generate.Service.of({
        text: () => Effect.succeed(""),
        image: () => Effect.die("unused"),
        decisions: (input) =>
          Effect.sync(() => {
            fixture.decisions.push(input)
            return {
              answers: input.questions.map((question) =>
                question.type === "choice"
                  ? {
                      type: "choice" as const,
                      name: question.name,
                      choice: question.choices[0].value,
                      probabilities: [{ value: question.choices[0].value, probability: 1 }],
                      confidence: 1,
                    }
                  : { type: "predicate" as const, name: question.name, probability: 0.9 },
              ),
            }
          }),
        video: {
          start: (input) =>
            Effect.suspend(() => {
              fixture.starts.push(input)
              return Effect.succeed({ id: "req_1" })
            }),
          status: (model, id) =>
            Effect.sync(() => {
              fixture.reads.push({ model, id })
              return { status: "completed" } as const
            }),
          result: () =>
            Effect.sync(() =>
              Array.from({ length: fixture.videos }, (_, index) => ({
                mime: "video/mp4",
                stream: Stream.make(MP4, Uint8Array.of(index)),
              })),
            ),
          cancel: () => Effect.die("unused"),
        },
      }),
    ),
  ),
)

const videoModel = (providerID: string, id: string) =>
  Effect.gen(function* () {
    const catalog = yield* Provider.Service
    yield* catalog.transform((editor) =>
      editor.models.update(Provider.ID.make(providerID), Model.ID.make(id), (model) => {
        model.type = "video"
      }),
    )
  })

const setup = (providerID = "test") =>
  Effect.gen(function* () {
    fixture.starts.length = 0
    fixture.decisions.length = 0
    fixture.reads.length = 0
    fixture.assertions.length = 0
    fixture.denyAction = undefined
    fixture.readOutcome = undefined
    fixture.denyResource = undefined
    fixture.videos = 1
    const plugins = yield* Plugin.Service
    const sessions = yield* Session.Service
    const location = yield* Location.Service
    const host = yield* PluginHost.make(plugins, "test")
    yield* VideoGenerateTool.Plugin.effect(host)
    yield* OpenCodeTools.Plugin.effect(host)
    const session = yield* sessions.create({
      location: Location.Ref.make({ directory: location.directory }),
      model: Model.Ref.make({ providerID: Provider.ID.make(providerID), id: Model.ID.make("chat") }),
    })
    const registry = yield* Tool.Service
    const run = (input: Record<string, unknown>) =>
      executeTool(registry, {
        sessionID: session.id,
        ...toolIdentity,
        call: { type: "tool-call", id: `call-${JSON.stringify(input)}`, name: VideoGenerateTool.name, input },
      })
    const notices: { text: string; metadata?: Record<string, unknown> }[] = []
    const bus = yield* Bus.Service
    yield* bus.subscribe(SessionEvent.InboxEnqueued).pipe(
      Stream.runForEach((event) =>
        Effect.sync(() => {
          if (event.data.sessionID === session.id && event.data.item.type === "synthetic")
            notices.push(event.data.item.payload)
        }),
      ),
      Effect.forkScoped({ startImmediately: true }),
    )
    // VideoGeneration polls its jobs every 5 seconds on the test clock, so the wait advances it.
    const notice = Effect.fnUntraced(function* (result: { readonly metadata?: Record<string, unknown> }) {
      const find = () => notices.find((item) => item.metadata?.jobID === result.metadata?.jobID)
      yield* advance(() => find() !== undefined)
      return find()?.text
    })
    return { session, run, notice, directory: location.directory }
  })

const configure = (video_generate: ConfigExperimental.Info["video_generate"], machines?: boolean) =>
  Effect.gen(function* () {
    const config = yield* Config.Test
    yield* config.setEntries([
      new Document({
        type: "document",
        info: new Info({ experimental: new ConfigExperimental.Info({ video_generate, machines }) }),
      }),
    ])
    const bus = yield* Bus.Service
    yield* bus.publish(Event.Updated, {})
  })

const registered = Tool.Service.use((registry) => registry.list()).pipe(
  Effect.map((tools) => tools.some((tool) => tool.name === VideoGenerateTool.name && tool.options?.codemode === true)),
)
// Catalog and config changes reach the tool through events, so wait for them instead of a fixed delay.
const until = (expected: boolean) =>
  registered.pipe(
    Effect.repeat({ until: (value) => value === expected, schedule: Schedule.spaced("5 millis") }),
    Effect.timeout("10 seconds"),
  )

const kinds = (assets: ReadonlyArray<Media.Asset> | undefined) => assets?.map((asset) => asset.mediaType)

describe("generate_video", () => {
  it.live("is on by default while a video model is available, and off with experimental.video_generate: false", () =>
    Effect.gen(function* () {
      yield* setup()
      expect(yield* registered).toBe(false)
      yield* videoModel("test", "director")
      expect(yield* until(true)).toBe(true)
      yield* configure(false)
      expect(yield* until(false)).toBe(false)
      yield* configure({})
      expect(yield* until(true)).toBe(true)
    }),
  )

  it.effect("starts the job, saves every video it returns and lists them all in the notice", () =>
    Effect.gen(function* () {
      yield* videoModel("test", "director")
      const { run, notice, directory, session } = yield* setup()
      fixture.videos = 2
      yield* Effect.promise(() => fs.writeFile(path.join(directory, "first.png"), Buffer.from(PNG, "base64")))

      const result = yield* run({
        prompt: "the kite takes off",
        start: "first.png",
        end: "https://example.test/last.png",
        references: ["https://example.test/voice.mp3?sig=1", "https://example.test/motion.mp4"],
        duration: 6,
        aspect: "16:9",
        resolution: "720p",
        sound: true,
        path: "kite.mp4",
      })
      const file = path.join(directory, "kite.mp4")
      const second = path.join(directory, "kite-1.mp4")
      const id = String(result.metadata?.jobID)
      expect(id).toStartWith("video_")
      expect(result.metadata).toEqual({ jobID: id, path: file, model: "test/director" })
      expect(result.output).toBe(
        [
          `Video job ${id} started in the background with test/director. It will be saved to ${file}; if the model returns more than one video, the others are saved next to it with -1, -2, … added to the name.`,
          "You will be notified automatically when it finishes or fails. Videos usually take a few minutes.",
          "DO NOT sleep, poll, check whether the file exists, or request the same video again while it runs.",
          "Work on other tasks, or briefly tell the user what you started and end your response.",
        ].join("\n"),
      )
      expect(yield* notice(result)).toBe(
        `<background-result kind="video" id="${id}" state="completed">\nVideo request finished. Saved 2 videos: ${file}, ${second}.\n</background-result>`,
      )
      expect(new Uint8Array(yield* Effect.promise(() => fs.readFile(file)))).toEqual(Uint8Array.of(...MP4, 0))
      expect(new Uint8Array(yield* Effect.promise(() => fs.readFile(second)))).toEqual(Uint8Array.of(...MP4, 1))
      const blobs = yield* BlobStore.Service
      expect((yield* blobs.list({ sessionID: session.id })).data).toMatchObject([
        { sessionID: session.id, name: "kite-1.mp4" },
        { sessionID: session.id, name: "kite.mp4" },
      ])

      const start = fixture.starts[0]
      expect(start).toMatchObject({
        model: Model.Ref.make({ providerID: Provider.ID.make("test"), id: Model.ID.make("director") }),
        prompt: "the kite takes off",
        duration: 6,
        aspect: "16:9",
        resolution: "720p",
        sound: true,
      })
      expect(start?.start?.source).toMatchObject({ type: "bytes", mediaType: "image/png" })
      expect(start?.end?.source).toEqual({ type: "url", url: "https://example.test/last.png" })
      expect(kinds(start?.references)).toEqual(["audio/mpeg", "video/mp4"])
      // The server polls the provider's job ID that start returned.
      expect(fixture.reads).toEqual([
        {
          model: Model.Ref.make({ providerID: Provider.ID.make("test"), id: Model.ID.make("director") }),
          id: "req_1",
        },
      ])
      expect(fixture.assertions.map((item) => [item.action, item.resources])).toEqual([
        ["generate_video", ["test/director"]],
        ["edit", ["kite.mp4"]],
        ["read", ["first.png"]],
        ["webfetch", ["https://example.test/last.png"]],
        ["webfetch", ["https://example.test/voice.mp3?sig=1"]],
        ["webfetch", ["https://example.test/motion.mp4"]],
      ])
      expect(fixture.assertions[0]?.sessionID).toBe(session.id)
    }),
  )

  it.effect(
    "saves multi-video outputs inside a Windows machine's dotted directory and names blobs with remote basenames",
    () =>
      Effect.gen(function* () {
        yield* configure(undefined, true)
        yield* videoModel("test", "director")
        const machines = yield* Machines.Service
        const id = yield* machines.add("win")
        const worker = yield* makeWorker({ connect: (connection) => machines.connect(id, connection) }, undefined, {
          os: "win32",
          home: "C:\\Users\\worker",
          shell: "pwsh",
        })
        yield* worker.restore
        const machine = yield* machines.get(id)
        yield* machine.files.mkdir("C:\\Users\\worker\\Project.v2")

        const { run, notice, directory, session } = yield* setup()
        fixture.videos = 2

        const result = yield* run({ prompt: "a launch", path: "win:C:\\Users\\worker\\Project.v2\\out" }).pipe(
          Effect.provideService(Environment.CurrentWorkingDirectory, {
            absolute: AbsolutePath.make("C:\\Users\\worker\\Other"),
            environment: machine,
          }),
        )
        const jobs = yield* Job.Service
        expect(yield* jobs.pendingBackground).toMatchObject([
          {
            id: result.metadata?.jobID,
            recovery: {
              kind: "video",
              sessionID: session.id,
              path: "C:\\Users\\worker\\Project.v2\\out",
              target: {
                base: { absolute: "C:\\Users\\worker\\Project.v2", environment: { id: "win" } },
                cwd: { absolute: "C:\\Users\\worker\\Other", environment: { id: "win" } },
                authorizedExternal: ["win:C:/Users/worker/Project.v2/*"],
              },
            },
          },
        ])
        expect(yield* notice(result)).toContain(
          "Saved 2 videos: C:\\Users\\worker\\Project.v2\\out, C:\\Users\\worker\\Project.v2\\out-1.",
        )
        expect(new Uint8Array((yield* machine.files.read("C:\\Users\\worker\\Project.v2\\out")).bytes)).toEqual(
          Uint8Array.of(...MP4, 0),
        )
        expect(new Uint8Array((yield* machine.files.read("C:\\Users\\worker\\Project.v2\\out-1")).bytes)).toEqual(
          Uint8Array.of(...MP4, 1),
        )
        const blobs = yield* BlobStore.Service
        expect((yield* blobs.list({ sessionID: session.id })).data).toMatchObject([
          { sessionID: session.id, name: "out-1" },
          { sessionID: session.id, name: "out" },
        ])
        expect(yield* Effect.promise(() => fs.readdir(directory))).toEqual([])
        expect(fixture.assertions.filter((item) => item.action === "external_directory")).toHaveLength(1)
      }),
  )

  it.effect("rejects a dangling primary output before submission and accepts usable local paths", () =>
    Effect.gen(function* () {
      if (process.platform === "win32") return
      yield* videoModel("test", "director")
      const { run, notice, directory } = yield* setup()
      const primary = path.join(directory, "take.mp4")
      const alias = path.join(directory, "take-1.mp4")
      const body = path.join(directory, "body.mp4")
      yield* Effect.promise(() => fs.symlink("body.mp4", alias))

      const rejected = yield* run({ prompt: "dangling", path: "take-1.mp4" })
      expect(rejected.status).toBe("error")
      expect(rejected.error?.message).toContain("Use a direct file path")
      expect(fixture.starts).toEqual([])
      expect(yield* (yield* Job.Service).pendingBackground).toEqual([])
      expect(yield* Effect.promise(() => fs.readlink(alias))).toBe("body.mp4")
      expect(yield* Effect.promise(() => Bun.file(body).exists())).toBe(false)

      // An unused numbered destination must not prevent a single-video export.
      const direct = yield* run({ prompt: "direct", path: "take.mp4" })
      expect(yield* notice(direct)).toContain(`Saved video: ${primary}`)
      expect((yield* (yield* Environment.Service).files.read(primary)).bytes).toEqual(Uint8Array.of(...MP4, 0))
      expect(yield* Effect.promise(() => Bun.file(body).exists())).toBe(false)

      // An existing regular referent can still be approved for an overwrite.
      yield* Effect.promise(() => fs.writeFile(body, "original"))
      const linked = yield* run({ prompt: "linked", path: "take-1.mp4" })
      expect(yield* notice(linked)).toContain(`Saved video: ${alias}`)
      expect((yield* (yield* Environment.Service).files.read(body)).bytes).toEqual(Uint8Array.of(...MP4, 0))
      expect(yield* Effect.promise(() => fs.readlink(alias))).toBe("body.mp4")
      expect(fixture.starts.map((request) => request.prompt)).toEqual(["direct", "linked"])
    }),
  )

  it.effect("rejects a regular file in the output directory chain before submitting a video", () =>
    Effect.gen(function* () {
      yield* videoModel("test", "director")
      const { run, notice, directory } = yield* setup()
      const folder = path.join(directory, "folder")
      const blocker = path.join(folder, "file")
      yield* Effect.promise(() => fs.mkdir(folder))
      yield* Effect.promise(() => fs.writeFile(blocker, "keep"))
      const blocked = ["folder/file/out.mp4", "folder/file/new/deeper/out.mp4"]
      const valid = ["new/nested/out.mp4"]
      if (process.platform !== "win32") {
        yield* Effect.promise(() => fs.symlink(folder, path.join(directory, "alias")))
        yield* Effect.promise(() => fs.symlink(blocker, path.join(directory, "file-alias")))
        blocked.push("alias/file/child/out.mp4", "file-alias/out.mp4")
        valid.push("alias/new/nested/out.mp4")
      }
      for (const file of blocked) {
        const result = yield* run({ prompt: "blocked", path: file })
        expect(result.status).toBe("error")
        if (file.startsWith("folder/")) expect(result.error?.message).toContain("A file blocks the output directory")
      }
      expect(fixture.starts).toEqual([])
      expect(fixture.assertions.some((item) => item.action === "edit")).toBe(false)
      expect(yield* (yield* Job.Service).pendingBackground).toEqual([])
      expect(yield* Effect.promise(() => fs.readFile(blocker, "utf8"))).toBe("keep")

      for (const file of valid) {
        const output = path.join(directory, file)
        const result = yield* run({ prompt: "new", path: file })
        expect(yield* notice(result)).toContain(`Saved video: ${output}`)
        expect(new Uint8Array(yield* Effect.promise(() => fs.readFile(output)))).toEqual(Uint8Array.of(...MP4, 0))
      }
      expect(fixture.starts).toHaveLength(valid.length)
    }),
  )

  it.effect("enforces edit deny and overwrite checks on derived -1 outputs and blocks workspace-root escapes", () =>
    Effect.gen(function* () {
      yield* videoModel("test", "director")
      const { run, notice, directory } = yield* setup()
      fixture.videos = 2

      // Workspace-root path ("." -> directory) would write directory-1 outside the workspace; external_directory runs in foreground.
      fixture.denyAction = "external_directory"
      const escaped = yield* run({ prompt: "escape", path: "." })
      expect(escaped.status).toBe("error")
      expect(fixture.starts).toEqual([])
      expect(fixture.assertions.map((item) => [item.action, item.resources])).toEqual([
        ["generate_video", ["test/director"]],
        ["external_directory", [path.join(path.dirname(directory), "*").replaceAll("\\", "/")]],
      ])

      fixture.denyAction = undefined
      yield* Effect.promise(() => fs.mkdir(path.join(directory, "folder")))
      const folder = yield* run({ prompt: "directory", path: "folder" })
      expect(folder.status).toBe("error")
      expect(folder.error?.message).toContain("must be a regular file")
      expect(fixture.starts).toEqual([])

      // An edit deny rule matching *-1* rejects the derived output before writing it.
      fixture.denyResource = /-1\.mp4$/
      const denied = yield* run({ prompt: "two takes", path: "take.mp4" })
      expect(yield* notice(denied)).toContain("Permission denied: edit")
      expect(yield* Effect.promise(() => Bun.file(path.join(directory, "take-1.mp4")).exists())).toBe(false)

      // Pre-existing take-1.mp4 triggers an explicit edit assertion on overwrite.
      fixture.assertions.length = 0
      fixture.denyResource = undefined
      yield* Effect.promise(() => fs.writeFile(path.join(directory, "take-1.mp4"), "old"))
      expect(yield* notice(yield* run({ prompt: "two takes", path: "take.mp4" }))).toContain("Saved 2 videos:")
      expect(fixture.assertions.filter((item) => item.action === "edit").map((item) => item.resources)).toEqual([
        ["take.mp4"],
        ["take-1.mp4"],
      ])
    }),
  )

  it.effect("keeps recovered video blobs without overwriting unverified output files", () =>
    Effect.gen(function* () {
      const { directory, session, notice } = yield* setup()
      const environment = yield* Environment.Service
      const blobs = yield* BlobStore.Service
      const videos = yield* VideoGeneration.Service
      const blob = yield* blobs.write(Stream.make(MP4))
      const authorization = {
        access: yield* FileAccess.Service,
        permission: yield* Permission.Service,
        context: { ...toolIdentity, sessionID: session.id, id: Tool.CallID.make("call_recovered") },
        base: { absolute: directory, environment: { id: environment.id } },
        authorizedExternal: new Set<string>(),
      }
      const jobs = yield* Job.Service
      const sessions = yield* Session.Service
      let stored: string | undefined
      const resume = Effect.fnUntraced(function* (name: string, explicit = true) {
        const videoID = VideoID.create()
        yield* VideoGenerateTool.track({
          jobs,
          sessions: {
            synthetic: (input) =>
              Effect.gen(function* () {
                stored = (yield* jobs.pendingBackground).find((row) => row.id === videoID)?.error
                return yield* sessions.synthetic(input)
              }),
          },
          videos: { ...videos, wait: (id) => Effect.succeed({ id, status: "completed", blobs: [blob, blob] }) },
          blobs,
          environment,
          scope: yield* Effect.scope,
          notificationID: SessionMessage.ID.create(),
          sessionID: session.id,
          videoID,
          path: path.join(directory, name),
          authorization: explicit ? authorization : undefined,
        })
        return yield* notice({ metadata: { jobID: videoID } })
      })

      const first = path.join(directory, "first.mp4")
      yield* Effect.promise(() => fs.writeFile(first, "replacement"))
      const refused = yield* resume("first.mp4")
      expect(refused).toContain("Refusing to overwrite")
      expect(refused).toContain(`Saved video: ${path.join(directory, "first-1.mp4")}`)
      expect((yield* environment.files.read(path.join(directory, "first-1.mp4"))).bytes).toEqual(MP4)
      expect(yield* resume("first.mp4", false)).toContain("Refusing to overwrite")
      // Permission.assert surfaces rejection without feedback as a defect.
      // It applies to this copy only. Interruption and unexpected defects still stop the batch.
      for (const outcome of ["decline", "interrupt", "defect"] as const) {
        const name = outcome + ".mp4"
        const existing = path.join(directory, name)
        const next = path.join(directory, outcome + "-1.mp4")
        yield* environment.files.write(existing, MP4)
        fixture.readOutcome = outcome
        const result = yield* resume(name)
        expect((yield* environment.files.read(existing)).bytes).toEqual(MP4)
        if (outcome === "decline") {
          expect(stored).toContain(`${existing}: Permission declined`)
          expect(stored).toContain(`Saved video: ${next}`)
          expect(result).toContain(stored!)
          expect((yield* environment.files.read(next)).bytes).toEqual(MP4)
        } else {
          expect(result).toContain(outcome === "interrupt" ? 'state="cancelled"' : "Unexpected read defect")
          expect(yield* Effect.promise(() => Bun.file(next).exists())).toBe(false)
        }
      }
      fixture.readOutcome = undefined
      const sibling = path.join(directory, "second-1.mp4")
      yield* Effect.promise(() => fs.writeFile(sibling, "unrelated"))
      const partial = yield* resume("second.mp4")
      expect(partial).toContain("Refusing to overwrite")
      expect(stored).toContain(`Saved video: ${path.join(directory, "second.mp4")}`)
      expect(partial).toContain(stored!)
      expect((yield* environment.files.read(path.join(directory, "second.mp4"))).bytes).toEqual(MP4)
      expect(yield* Effect.promise(() => fs.readFile(sibling, "utf8"))).toBe("unrelated")
      if (process.platform !== "win32") {
        yield* Effect.promise(() => fs.symlink(first, path.join(directory, "alias.mp4")))
        expect(yield* resume("alias.mp4")).toContain("Refusing to overwrite")
        const folder = path.join(directory, "folder")
        yield* Effect.promise(() => fs.mkdir(folder))
        yield* Effect.promise(() => fs.symlink(folder, path.join(directory, "redirect")))
        const redirected = path.join("redirect", "new.mp4")
        expect(yield* resume(redirected, false)).toContain("Refusing to redirect")
        fixture.denyAction = "edit"
        expect(yield* resume(redirected)).toContain("Permission denied: edit")
        expect(yield* Effect.promise(() => fs.readdir(folder))).toEqual([])
        fixture.denyAction = undefined
      }
      expect(yield* Effect.promise(() => fs.readFile(first, "utf8"))).toBe("replacement")
      expect(yield* blobs.get(blob.id)).toEqual(blob)
      const primary = path.join(directory, "new.mp4")
      const numbered = path.join(directory, "new-1.mp4")
      expect(yield* resume("new.mp4")).toContain(`Saved 2 videos: ${primary}, ${numbered}`)
      expect((yield* environment.files.read(primary)).bytes).toEqual(MP4)
      expect((yield* environment.files.read(numbered)).bytes).toEqual(MP4)
      // A restart between copies must not rewrite a completed primary output.
      const prior = yield* Effect.promise(() => fs.stat(primary, { bigint: true }))
      yield* Effect.promise(() => fs.unlink(numbered))
      expect(yield* resume("new.mp4")).toContain("Saved 2 videos")
      expect((yield* Effect.promise(() => fs.stat(primary, { bigint: true }))).ctimeNs).toBe(prior.ctimeNs)
      expect((yield* environment.files.read(numbered)).bytes).toEqual(MP4)
      // Neither a prefix nor same-length unrelated content proves this is our file.
      for (const other of [MP4.slice(0, 3), new Uint8Array(MP4.length)]) {
        yield* environment.files.write(primary, other)
        expect(yield* resume("new.mp4")).toContain("Refusing to overwrite")
        expect((yield* environment.files.read(primary)).bytes).toEqual(other)
      }
    }),
  )

  for (const failure of ["cleanup", "verification", "both"] as const) {
    it.effect(`reports committed video bytes after a failure in ${failure}`, () =>
      Effect.gen(function* () {
        // The Linux driver unlinks the staged file through the pinned directory.
        if (process.platform !== "linux") return
        yield* videoModel("test", "director")
        const { directory, run, notice } = yield* setup()
        const file = path.join(directory, "published.mp4")
        const unlink = fs.unlink
        const stat = spyOn(fs, "stat")
        const denied = Object.assign(new Error("Traversal denied"), { code: "EACCES" })
        const cleanup = spyOn(fs, "unlink").mockImplementation(async (name) => {
          if (typeof name !== "string" || !path.basename(name).startsWith(".opencode-copy-")) return unlink(name)
          // Simulate traversal access being revoked after publication.
          if (failure !== "cleanup") stat.mockRejectedValueOnce(denied)
          if (failure !== "verification") throw denied
          return unlink(name)
        })
        try {
          const result = yield* notice(yield* run({ prompt: "a launch", path: "published.mp4" }))
          expect(result).toContain('state="completed"')
          expect(result).toContain(`Saved video: ${file}`)
          if (failure !== "cleanup") {
            expect(result).toContain(`Published ${file}, but could not verify it afterward.`)
            expect(result).toContain("Inspect the destination before retrying.")
          } else expect(result).not.toContain("could not verify")
          const stage = (yield* Effect.promise(() => fs.readdir(directory))).find((name) =>
            name.startsWith(".opencode-copy-"),
          )
          if (failure !== "verification") {
            expect(stage).toBeDefined()
            expect(result).toContain(`Could not safely remove the temporary file at ${path.join(directory, stage!)}`)
          } else {
            expect(stage).toBeUndefined()
            expect(result).not.toContain(".opencode-copy-")
          }
          expect((yield* (yield* Environment.Service).files.read(file)).bytes).toEqual(Uint8Array.of(...MP4, 0))
        } finally {
          cleanup.mockRestore()
          stat.mockRestore()
        }
      }),
    )
  }

  it.effect("rechecks a recovered symlink's referent after reading the approved descriptor", () =>
    Effect.gen(function* () {
      if (process.platform === "win32") return
      const { directory, session, notice } = yield* setup()
      const environment = yield* Environment.Service
      const jobs = yield* Job.Service
      const sessions = yield* Session.Service
      const blobs = yield* BlobStore.Service
      const videos = yield* VideoGeneration.Service
      const blob = yield* blobs.write(Stream.make(MP4))
      const access = yield* FileAccess.Service
      const permission = yield* Permission.Service
      for (const change of ["none", "replace", "edit"] as const) {
        const file = path.join(directory, change + ".mp4")
        const body = file + ".body"
        yield* Effect.promise(() => fs.writeFile(body, "original"))
        yield* Effect.promise(() => fs.symlink(body, file))
        const target = yield* access.resolve({ path: file, kind: "file" })
        let overwrites: readonly string[] | undefined
        const copy = Effect.fnUntraced(function* (initial: boolean) {
          const videoID = VideoID.create()
          yield* VideoGenerateTool.track({
            jobs,
            sessions: {
              synthetic: (input) =>
                Effect.gen(function* () {
                  const recovery = (yield* jobs.pendingBackground).find((row) => row.id === videoID)?.recovery
                  if (recovery?.kind === "video") overwrites = recovery.overwrites
                  return yield* sessions.synthetic(input)
                }),
            },
            videos: { ...videos, wait: (id) => Effect.succeed({ id, status: "completed", blobs: [blob] }) },
            blobs,
            environment,
            scope: yield* Effect.scope,
            notificationID: SessionMessage.ID.create(),
            sessionID: session.id,
            videoID,
            path: file,
            overwrites,
            authorization: {
              ...(initial ? { target } : {}),
              access,
              permission,
              context: { ...toolIdentity, sessionID: session.id, id: Tool.CallID.make("call_alias") },
              base: { absolute: directory, environment: { id: environment.id } },
              authorizedExternal: new Set<string>(),
            },
          })
          return yield* notice({ metadata: { jobID: videoID } })
        })
        expect(yield* copy(true)).toContain(`Saved video: ${file}`)
        expect(overwrites).toHaveLength(1)
        const stream = environment.files.stream!
        const replacement = new Uint8Array(MP4.length)
        const spy = spyOn(environment.files, "stream").mockImplementation((name, options) =>
          stream(name, options).pipe(
            Stream.tap(() =>
              Effect.promise(async () => {
                if (name !== file || change === "none") return
                if (change === "replace") await fs.rename(body, body + ".old")
                await fs.writeFile(body, replacement)
              }),
            ),
          ),
        )
        try {
          const result = yield* copy(false)
          if (change === "none") expect(result).toContain(`Saved video: ${file}`)
          else {
            expect(result).toContain('state="error"')
            expect(result).toContain("Could not verify the video file after reading it")
            expect(result).not.toContain(`Saved video: ${file}`)
            expect((yield* environment.files.read(file)).bytes).toEqual(replacement)
          }
        } finally {
          spy.mockRestore()
        }
      }
    }),
  )

  it.effect("restarts interrupted video copies only on their approved files", () =>
    Effect.gen(function* () {
      const { directory, session, notice } = yield* setup()
      const environment = yield* Environment.Service
      const blobs = yield* BlobStore.Service
      const videos = yield* VideoGeneration.Service
      const blob = yield* blobs.write(Stream.make(MP4))
      const authorization = {
        access: yield* FileAccess.Service,
        permission: yield* Permission.Service,
        context: { ...toolIdentity, sessionID: session.id, id: Tool.CallID.make("call_interrupted") },
        base: { absolute: directory, environment: { id: environment.id } },
        authorizedExternal: new Set<string>(),
      }
      for (const state of ["new", "empty", "partial", "successor", "changed", "readDenied", "denied"] as const) {
        const file = path.join(directory, state + ".mp4")
        if (state !== "new") yield* Effect.promise(() => fs.writeFile(file, "old"))
        const target = yield* authorization.access.resolve({ path: file, kind: "file" })
        const videoID = VideoID.create()
        const input = {
          sessions: yield* Session.Service,
          videos: {
            ...videos,
            wait: (id: VideoID) => Effect.succeed({ id, status: "completed" as const, blobs: [blob] }),
          },
          environment,
          notificationID: SessionMessage.ID.create(),
          sessionID: session.id,
          videoID,
          path: file,
        }
        const prefix = MP4.slice(0, state === "empty" ? 0 : 4)
        const recovery = yield* Effect.scoped(
          Effect.gen(function* () {
            const jobs = yield* Job.make
            const copying = yield* Deferred.make<void>()
            const paused = Stream.make(prefix).pipe(
              Stream.concat(Stream.fromEffect(Deferred.succeed(copying, undefined).pipe(Effect.andThen(Effect.never)))),
            )
            yield* VideoGenerateTool.track({
              ...input,
              jobs,
              blobs: { ...blobs, content: () => Effect.succeed(paused) },
              scope: yield* Effect.scope,
              authorization: { ...authorization, target },
            })
            yield* Deferred.await(copying)
            const row = (yield* jobs.pendingBackground).find((row) => row.id === videoID)
            if (row?.recovery.kind !== "video") throw new Error("Missing video recovery")
            if (state === "new") {
              const stage = row.recovery.staging?.[0]
              if (!stage) throw new Error("Missing staging checkpoint")
              expect((yield* environment.files.read(stage)).bytes).toEqual(prefix)
            }
            return row.recovery
          }),
        )
        if (state === "new") {
          expect(yield* Effect.promise(() => Bun.file(file).exists())).toBe(false)
          // Simulate an abrupt exit where the normal scope cleanup could not run.
          yield* environment.files.write(recovery.staging![0], prefix)
        } else {
          expect((yield* environment.files.read(file)).bytes).toEqual(prefix)
          expect(recovery.overwrites).toHaveLength(1)
        }
        if (state === "successor") {
          yield* Effect.promise(() => fs.rename(file, file + ".old"))
          yield* environment.files.write(file, prefix)
        }
        if (state === "changed") yield* environment.files.write(file, Uint8Array.of(42))
        fixture.assertions.length = 0
        fixture.denyAction = state === "denied" ? "edit" : state === "readDenied" ? "read" : undefined
        yield* VideoGenerateTool.track({
          ...input,
          jobs: yield* Job.Service,
          blobs,
          scope: yield* Effect.scope,
          authorization,
          overwrites: recovery.overwrites,
          staging: recovery.staging,
        })
        const text = yield* notice({ metadata: { jobID: videoID } })
        if (state === "successor" || state === "changed" || fixture.denyAction) {
          expect(text).toContain(
            fixture.denyAction ? `Permission denied: ${fixture.denyAction}` : "Refusing to overwrite",
          )
          if (state === "readDenied") expect(fixture.assertions.map((item) => item.action)).toEqual(["read"])
          expect((yield* environment.files.read(file)).bytes).toEqual(state === "changed" ? Uint8Array.of(42) : prefix)
        } else {
          expect(text).toContain(`Saved video: ${file}`)
          expect((yield* environment.files.read(file)).bytes).toEqual(MP4)
          if (state === "new") {
            expect(text).toContain(`Check for a leftover staging file at ${recovery.staging![0]}`)
            expect((yield* environment.files.read(recovery.staging![0])).bytes).toEqual(prefix)
          } else expect(fixture.assertions.map((item) => item.action)).toEqual(["read", "edit"])
        }
      }
    }),
  )

  it.effect("reads media inputs in bounded chunks via readAhead and handles symlinks and size changes", () =>
    Effect.gen(function* () {
      yield* configure(undefined, true)
      yield* videoModel("test", "director")
      const machines = yield* Machines.Service
      const id = yield* machines.add("gpu")
      const overrides: { statSize?: number; readSize?: number } = {}
      const calls = new Map<number, string>()
      const worker = yield* makeWorker({
        connect: (connection) =>
          machines.connect(id, {
            ...connection,
            send: (message) => {
              if (message.type === "fs") calls.set(message.req, message.call)
              connection.send(message)
            },
            messages: connection.messages.pipe(
              Stream.map((message) => {
                if (message.type !== "fs" || !message.ok) return message
                const call = calls.get(message.req)
                if (call === "stat" && overrides.statSize !== undefined && message.result && "size" in message.result)
                  return { ...message, result: { ...message.result, size: overrides.statSize } }
                if (call === "read" && overrides.readSize !== undefined && message.result && "info" in message.result)
                  return {
                    ...message,
                    result: { ...message.result, info: { ...message.result.info, size: overrides.readSize } },
                  }
                return message
              }),
            ),
          }),
      })
      yield* worker.restore
      const machineFiles = Environment.makeFiles(worker.files)
      const { run } = yield* setup()

      // 1.5 MiB valid MP4 payload: requires multiple chunks (256 KiB, 512 KiB, 1 MiB) and never calls un-ranged read.
      const large = new Uint8Array(1536 * 1024)
      large.set(MP4, 0)
      for (let i = MP4.length; i < large.length; i++) large[i] = i & 0xff
      yield* machineFiles.write("/home/worker/clip.mp4", large)
      yield* worker.files.symlink("clip.mp4", "/home/worker/clip-link.mp4")

      const okResult = yield* run({ prompt: "animate", references: ["gpu:/home/worker/clip.mp4"] })
      expect(okResult).toMatchObject({ status: "completed" })
      const readCalls = worker.received.filter(
        (message): message is Extract<typeof message, { type: "fs"; call: "read" }> =>
          message.type === "fs" && message.call === "read",
      )
      expect(readCalls.length).toBeGreaterThanOrEqual(3)
      expect(readCalls.every((call) => call.range !== undefined && call.range.length <= 1024 * 1024)).toBe(true)
      const ref = fixture.starts[0]?.references?.[0]
      expect(ref?.source.type).toBe("bytes")
      if (ref?.source.type === "bytes") expect(ref.source.data).toEqual(large)

      // Symlink to multi-chunk file follows target size instead of truncating to symlink name length.
      fixture.starts.length = 0
      const linkResult = yield* run({ prompt: "animate", references: ["gpu:/home/worker/clip-link.mp4"] })
      expect(linkResult).toMatchObject({ status: "completed" })
      const linkRef = fixture.starts[0]?.references?.[0]
      expect(linkRef?.source.type).toBe("bytes")
      if (linkRef?.source.type === "bytes") expect(linkRef.source.data).toEqual(large)

      // File growing past MAX_INPUT_BYTES after stat is rejected cleanly.
      fixture.starts.length = 0
      overrides.statSize = 1024
      overrides.readSize = VideoGenerateTool.MAX_INPUT_BYTES + 1
      const grewTooBig = yield* run({ prompt: "animate", references: ["gpu:/home/worker/clip.mp4"] })
      expect(grewTooBig.status).toBe("error")
      expect(grewTooBig.error?.message).toContain("is larger than 100 MiB.")
      expect(fixture.starts).toEqual([])

      // File growing within MAX_INPUT_BYTES after stat still reads all bytes.
      overrides.readSize = undefined
      const grewOk = yield* run({ prompt: "animate", references: ["gpu:/home/worker/clip.mp4"] })
      expect(grewOk).toMatchObject({ status: "completed" })
      const grewRef = fixture.starts[0]?.references?.[0]
      expect(grewRef?.source.type).toBe("bytes")
      if (grewRef?.source.type === "bytes") expect(grewRef.source.data).toEqual(large)

      // File truncated after stat returns exact truncated bytes.
      fixture.starts.length = 0
      const truncated = large.slice(0, 300 * 1024)
      yield* machineFiles.write("/home/worker/shrunk.mp4", truncated)
      overrides.statSize = large.length
      const shrunkOk = yield* run({ prompt: "animate", references: ["gpu:/home/worker/shrunk.mp4"] })
      expect(shrunkOk).toMatchObject({ status: "completed" })
      const shrunkRef = fixture.starts[0]?.references?.[0]
      expect(shrunkRef?.source.type).toBe("bytes")
      if (shrunkRef?.source.type === "bytes") expect(shrunkRef.source.data).toEqual(truncated)
    }),
  )
})

describe("classify", () => {
  it.live("registers once a decision model is available and returns answers by name", () =>
    Effect.gen(function* () {
      const { session } = yield* setup()
      yield* ClassifyTool.Plugin.effect(yield* PluginHost.make(yield* Plugin.Service, "test"))
      const classify = Tool.Service.use((registry) => registry.list()).pipe(
        Effect.map((tools) => tools.some((tool) => tool.name === ClassifyTool.name && tool.options?.codemode === true)),
      )
      expect(yield* classify).toBe(false)
      const catalog = yield* Provider.Service
      yield* catalog.transform((editor) =>
        editor.models.update(Provider.ID.make("test"), Model.ID.make("judge"), (model) => {
          model.type = "decision"
        }),
      )
      yield* classify.pipe(
        Effect.repeat({ until: (value) => value, schedule: Schedule.spaced("5 millis") }),
        Effect.timeout("10 seconds"),
      )

      const result = yield* executeTool(yield* Tool.Service, {
        sessionID: session.id,
        ...toolIdentity,
        call: {
          type: "tool-call",
          id: "call-classify",
          name: ClassifyTool.name,
          input: {
            input: "Sorry about that, refunding you now.",
            questions: [{ type: "predicate", name: "apology", instructions: "The reply apologizes." }],
          },
        },
      })
      expect(result.output).toEqual({ apology: { type: "predicate", probability: 0.9 } })
      expect(result.content).toEqual([{ type: "text", text: "apology: true 0.9" }])
      expect(result.metadata).toMatchObject({ model: "test/judge" })
      expect(fixture.decisions).toMatchObject([
        {
          model: { providerID: "test", id: "judge" },
          input: [{ type: "text", text: "Sorry about that, refunding you now." }],
        },
      ])

      // Loose input: one object becomes a JSON part, and numeric choices are sent and answered as strings.
      const call = (input: Record<string, unknown>) =>
        Tool.Service.use((registry) =>
          executeTool(registry, {
            sessionID: session.id,
            ...toolIdentity,
            call: { type: "tool-call", id: `call-${JSON.stringify(input)}`, name: ClassifyTool.name, input },
          }),
        )
      const rating = yield* call({
        input: { stars: 5, text: "Great" },
        questions: [
          { type: "choice", name: "rating", instructions: "The rating.", choices: [{ value: 5 }, { value: 1 }] },
        ],
      })
      expect(rating.output).toEqual({
        rating: { type: "choice", choice: "5", probabilities: [{ value: "5", probability: 1 }], confidence: 1 },
      })
      expect(fixture.decisions[1]).toMatchObject({
        input: [{ type: "json", value: { stars: 5, text: "Great" } }],
        questions: [{ choices: [{ value: "5" }, { value: "1" }] }],
      })
      expect(yield* call({ input: "x", questions: ["Is it a bug?"] })).toMatchObject({
        status: "error",
        error: {
          message: expect.stringContaining('questions[0]: Expected a question object, e.g. { type: "predicate"'),
        },
      })
    }),
  )
})
