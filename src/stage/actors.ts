import { lstatSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect, Exit, Scope } from "effect";
import type { Page } from "playwright";
import { tryBrowser } from "../browser.js";
import {
  attachNative,
  openProducer,
  producerConfig,
  type SurfaceOptions,
} from "../director/surfaces.js";
import type { NativeAppHandle } from "../native/driver.js";
import { recordingSegments } from "../compositor/plan.js";
import { CaptureError, messageOf, StepError } from "../errors.js";
import { LAYOUT_FILE } from "../layout-log.js";
import { auditRecording } from "../privacy/audit.js";
import type { TakeCapture } from "../runner/capture.js";
import { Session } from "../runner/session.js";
import { watchLoading, type LoadingLog } from "../runner/loading.js";
import { TAKE_FILE, type StageTake } from "../schema/take.js";
import type { RecordingManifest, ScenarioConfig } from "../types.js";
import { createStageOrchestrator } from "./orchestrator.js";
import type { StageOrchestrator, SurfaceTrack } from "./types.js";

export interface SessionStage {
  stage: StageOrchestrator;
  surface(id: string, options: SurfaceOptions): Effect.Effect<Session, StepError>;
  isLoading(): boolean;
  log: (message: string) => void;
}

interface Actor {
  session: Session;
  capture: TakeCapture;
  native?: NativeAppHandle;
  loading?: LoadingLog;
  dir: string;
}

interface StageHost {
  page: Page | null;
  config: ScenarioConfig;
  baseDir?: string;
  outDir: string;
  capture?: TakeCapture;
  fast?: boolean;
  log: (message: string) => void;
  storedConfig: (config: ScenarioConfig) => ScenarioConfig;
  chaptered?: () => boolean;
}

// A retry may reuse a directory. Never follow a link into another recording or retain its raw frames.
function prepareDirectory(root: string, dir: string) {
  for (const path of [join(root, "surfaces"), dir]) {
    mkdirSync(path, { recursive: true });
    if (lstatSync(path).isSymbolicLink())
      throw new CaptureError({ message: `Expected a surface directory at ${path}, not a link.` });
  }
  for (const name of ["frames", LAYOUT_FILE, "manifest.json"]) {
    const path = join(dir, name);
    rmSync(path, { recursive: name === "frames", force: true });
  }
}

const actorError = (id: string, cause: unknown) =>
  new StepError({ step: `actor ${id}`, message: messageOf(cause), cause });
const write = (file: string, data: RecordingManifest | StageTake) =>
  Effect.try({
    try: () => writeFileSync(file, JSON.stringify(data, null, 2)),
    catch: (cause) =>
      new CaptureError({ message: `Cannot write ${file}: ${messageOf(cause)}`, cause }),
  });

/** The child scope is installed before the runner's save finalizer, including for actors opened later. */
export const makeSessionStage = Effect.fn("Stage.makeSessionStage")(function* (host: StageHost) {
  const scope = yield* Scope.fork(yield* Effect.scope);
  const { capture, config, log } = host;
  const origin = capture?.origin ?? Date.now();
  const masks = new Map<string, (value: string) => string>();
  const stage = createStageOrchestrator(
    {
      origin,
      now: () => capture?.now() ?? performance.timeOrigin + performance.now() - origin,
      toTake: (wall) => capture?.timeline?.toTake(wall) ?? wall - origin,
    },
    {
      id: "root",
      dir: ".",
      kind: host.page ? "browser" : "native",
      viewport: config.viewport,
      role: "root",
    },
    (text) => {
      for (const mask of masks.values()) text = mask(text);
      return text;
    },
  );
  const actors: Actor[] = [];
  let writing = true;
  const probeLastFrame = async () => {
    const root = (await capture?.probeLastFrame?.()) ?? capture?.lastFrameWallMs?.() ?? 0;
    return Math.max(root, ...actors.map((actor) => actor.capture.lastFrameWallMs?.() ?? 0));
  };

  const open = Effect.fn("Stage.openActor")(function* (id: string, options: SurfaceOptions) {
    if (capture?.clock || host.chaptered?.())
      return yield* new StepError({
        step: "surface",
        message: "Surfaces need one continuous take without a deterministic page clock.",
      });
    const native =
      options.kind === "native" ? yield* attachNative(options, config, log) : undefined;
    const track: SurfaceTrack = {
      id,
      kind: options.kind,
      role: "actor",
      dir: `surfaces/${id}`,
      label: options.label ?? id.charAt(0).toUpperCase() + id.slice(1),
      color: options.color,
      viewport: native
        ? {
            width: Math.round(native.window.bounds.width),
            height: Math.round(native.window.bounds.height),
            deviceScaleFactor: native.window.scale,
          }
        : { ...config.viewport, ...options.viewport },
    };
    const { cfg, mask } = yield* Effect.acquireRelease(
      Effect.try({
        try: () => {
          const setup = producerConfig(config, track, options);
          const rollback = stage.register(track);
          masks.set(id, setup.mask);
          return { ...setup, rollback };
        },
        catch: (cause) => actorError(id, cause),
      }),
      ({ rollback }, exit) =>
        Effect.sync(() => {
          if (Exit.isFailure(exit)) {
            rollback();
            masks.delete(id);
          }
        }),
    );
    const dir = join(host.outDir, track.dir);
    if (capture)
      yield* Effect.try({
        try: () => prepareDirectory(host.outDir, dir),
        catch: (cause) => actorError(id, cause),
      });
    const { page, cast, layout } = yield* openProducer({
      stage,
      track,
      options,
      cfg,
      dir,
      browser: host.page?.context().browser(),
      native,
      recording: !!capture,
      writing,
      log,
    });
    const loading =
      page && cast && options.kind === "browser"
        ? yield* watchLoading(page, stage.toTake)
        : undefined;
    const session = yield* Effect.acquireRelease(
      Effect.sync(
        () =>
          new Session(
            page,
            cfg,
            stage.now,
            {
              dry: !capture,
              fast: host.fast,
              baseDir: host.baseDir,
              stage: controller,
              surfaceId: id,
              mask,
              native,
              match: options.kind === "terminal" ? options.match : undefined,
              timeline: capture?.timeline,
              probeLastFrame,
            },
            {
              onStep: async (name) => layout?.snapshot(name),
              onWaited: () => layout?.snapshot("wait"),
            },
          ),
      ),
      (s) =>
        Effect.andThen(
          Effect.sync(() => s.stopNativePolling()),
          s.closeSurfaces,
        ),
    );
    if (session.privacy) yield* tryBrowser(() => session.privacy!.start());
    if (options.kind === "browser" && options.url) yield* session.gotoEffect(options.url);
    if (
      options.kind === "code" &&
      (options.file || options.diff !== undefined || options.code !== undefined)
    )
      yield* session.codeEffect(options);
    yield* session.startRecordingEffect();
    layout?.snapshot("start");
    if (cast) {
      if (!native) cast.setWriting(writing);
      actors.push({ session, capture: cast, dir, native, loading });
    }
    return session;
  });

  const controller: SessionStage = {
    stage,
    log,
    // The native helper exposes its frame times only at stop, so keep its waits real.
    isLoading: () => actors.some((actor) => actor.native || actor.loading?.active()),
    surface: Effect.fn("Stage.surface")(function* (
      id: string,
      options: SurfaceOptions,
    ): Effect.fn.Return<Session, StepError> {
      const lifetime = yield* Scope.fork(scope);
      return yield* open(id, options).pipe(
        Scope.provide(lifetime),
        Effect.onError((cause) => Scope.close(lifetime, Exit.failCause(cause))),
        Effect.mapError((cause) => actorError(id, cause)),
      );
    }),
  };

  const save = Effect.fn("Stage.save")(function* (master: RecordingManifest) {
    if (stage.surfaces.length === 1 && !stage.stageEvents.length) return;
    const segments = recordingSegments(master.events, master.duration);
    const states = master.events.filter((e) => e.type === "recording");
    yield* Effect.forEach(
      actors,
      (actor) =>
        Effect.gen(function* () {
          const { session, dir, capture: cast } = actor;
          if (actor.native) yield* actor.native.assertPinned;
          const frames = (yield* cast.stop).map((frame) => ({
            ...frame,
            t: stage.toTake(cast.origin + frame.t),
          }));
          const opening = new Set(segments.map(([a]) => frames.filter((f) => f.t <= a).at(-1)));
          const kept = frames.filter(
            (f) => opening.has(f) || segments.some(([a, b]) => f.t >= a && f.t <= b),
          );
          const keep = new Set(kept);
          for (const f of frames)
            if (!keep.has(f)) rmSync(join(dir, "frames", f.file), { force: true });
          if (!kept.length || !cast.frameSize)
            return yield* new CaptureError({
              message: `No recorded frames for actor in ${dir}. Navigate the actor before recording.`,
            });
          const manifest: RecordingManifest = {
            version: 1,
            createdAt: master.createdAt,
            config: host.storedConfig(session.config),
            viewport: session.viewport,
            frameSize: cast.frameSize,
            frames: kept,
            duration: master.duration,
            events: [
              ...session.events.filter((e) => e.type !== "recording"),
              ...states,
              ...(actor.loading?.spans(master.duration) ?? []),
            ].sort((a, b) => a.t - b.t),
          };
          yield* write(join(dir, "manifest.json"), manifest);
          yield* auditRecording(dir, manifest, session.config, log).pipe(
            Effect.mapError((cause) => new CaptureError({ message: cause.message, cause })),
          );
          for (const note of session.drainNotes()) log(`! ${dir}: ${note}`);
        }),
      { concurrency: "unbounded" },
    );
    const file = join(host.outDir, TAKE_FILE);
    yield* write(file, {
      version: 2,
      createdAt: master.createdAt,
      updatedAt: master.createdAt,
      name: master.config.name,
      config: master.config,
      origin,
      chapters: [],
      surfaces: [...stage.surfaces],
      stageEvents: [...stage.stageEvents],
      signals: stage.signals.filter((signal) =>
        segments.some(([a, b]) => signal.t >= a && signal.t <= b),
      ),
      director: stage.director.rules,
    });
    return file;
  });
  return {
    controller,
    save,
    probeLastFrame,
    setWriting(on: boolean) {
      writing = on;
      // The native helper writes its own index at stop. Keep it complete so save can
      // also delete paused native frames from disk.
      for (const actor of actors) if (!actor.native) actor.capture.setWriting(on);
    },
  };
});
