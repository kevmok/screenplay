import { lstatSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect, Exit, Scope } from "effect";
import type { Page } from "playwright";
import {
  NAME_HELPER_SCRIPT,
  SAME_TAB_SCRIPT,
  resolveStorageState,
  tryBrowser,
} from "../browser.js";
import { recordingSegments } from "../compositor/plan.js";
import { CaptureError, messageOf, StepError } from "../errors.js";
import { LAYOUT_FILE } from "../layout-log.js";
import { auditRecording } from "../privacy/audit.js";
import { networkFixture } from "../privacy/har.js";
import { screencast, type Screencast, type TakeCapture } from "../runner/capture.js";
import { applyClean } from "../runner/clean.js";
import { layoutWriter } from "../runner/layout-writer.js";
import { Session } from "../runner/session.js";
import { TAKE_FILE, type StageTake } from "../schema/take.js";
import type { RecordingManifest, ScenarioConfig } from "../types.js";
import { createStageOrchestrator } from "./orchestrator.js";
import type { ActorOptions, StageOrchestrator, SurfaceTrack } from "./types.js";

export interface SessionStage {
  stage: StageOrchestrator;
  actor(id: string, options?: ActorOptions): Effect.Effect<Session, StepError>;
}

interface Actor {
  session: Session;
  capture: Screencast;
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
  );
  const actors: Actor[] = [];
  let writing = true;

  const open = Effect.fn("Stage.openActor")(function* (track: SurfaceTrack, options: ActorOptions) {
    const browser = host.page?.context().browser();
    if (!browser || capture?.clock || host.chaptered?.())
      return yield* new StepError({
        step: "actor",
        message: "Actors need a browser screencast on one continuous take.",
      });
    const { viewport, id } = track;
    const cfg: ScenarioConfig = {
      ...config,
      viewport,
      browser: {
        ...config.browser,
        storageState: undefined,
        userDataDir: undefined,
        colorScheme: options.colorScheme ?? config.browser.colorScheme,
      },
    };
    const storageState = yield* resolveStorageState({
      ...cfg.browser,
      storageState: options.storageState,
    });
    const context = yield* Effect.acquireRelease(
      tryBrowser(() =>
        browser.newContext({
          viewport: { width: viewport.width, height: viewport.height },
          deviceScaleFactor: viewport.deviceScaleFactor,
          isMobile: viewport.isMobile,
          hasTouch: viewport.hasTouch,
          colorScheme: cfg.browser.colorScheme,
          storageState,
          locale: cfg.browser.locale,
          timezoneId: cfg.browser.timezoneId,
          ignoreHTTPSErrors: true,
          serviceWorkers: cfg.network?.mode === "replay" ? "block" : undefined,
        }),
      ),
      (context) =>
        tryBrowser(() => context.close()).pipe(
          Effect.timeoutOption(2000),
          Effect.catchTag("BrowserError", (e) =>
            Effect.sync(() => log(`Closing actor "${id}": ${e.message}`)),
          ),
        ),
    );
    context.setDefaultTimeout(cfg.browser.timeout);
    yield* tryBrowser(() => context.addInitScript(NAME_HELPER_SCRIPT));
    if (cfg.browser.sameTabLinks) yield* tryBrowser(() => context.addInitScript(SAME_TAB_SCRIPT));
    yield* applyClean(context, cfg);
    if (cfg.network?.mode === "replay")
      yield* tryBrowser(() => networkFixture(context, cfg.network!));
    const page = yield* tryBrowser(() => context.newPage());
    const dir = join(host.outDir, track.dir);
    if (capture)
      yield* Effect.try({
        try: () => prepareDirectory(host.outDir, dir),
        catch: (cause) => actorError(id, cause),
      });
    // CDP timestamps stay in wall time until mapped through the master's virtual offset ledger.
    const cast = capture
      ? yield* screencast(
          page,
          join(dir, "frames"),
          { ...cfg.capture, pacing: "realtime" },
          { deferMapping: true, writing },
        )
      : undefined;
    const layout = cast
      ? yield* layoutWriter(page, join(dir, LAYOUT_FILE), stage.now, viewport)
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
              timeline: capture?.timeline,
              probeLastFrame: async () => cast?.lastFrameWallMs?.() ?? 0,
            },
            {
              onStep: async (name) => layout?.snapshot(name),
              onWaited: () => layout?.snapshot("wait"),
            },
          ),
      ),
      (s) => s.closeSurfaces,
    );
    if (session.privacy) yield* tryBrowser(() => session.privacy!.start());
    if (options.url) yield* session.gotoEffect(options.url);
    yield* session.startRecordingEffect();
    layout?.snapshot("start");
    if (cast) actors.push({ session, capture: cast, dir });
    return session;
  });

  const controller: SessionStage = {
    stage,
    actor: Effect.fn("Stage.actor")(function* (
      id: string,
      options: ActorOptions = {},
    ): Effect.fn.Return<Session, StepError> {
      const track: SurfaceTrack = {
        id,
        kind: "browser",
        role: "actor",
        dir: `surfaces/${id}`,
        label: options.label ?? id.charAt(0).toUpperCase() + id.slice(1),
        color: options.color,
        viewport: { ...config.viewport, ...options.viewport },
      };
      // Reserve in script order before opening either page of a Promise.all.
      const rollback = yield* Effect.try({
        try: () => stage.register(track),
        catch: (cause) => actorError(id, cause),
      });
      const lifetime = yield* Scope.fork(scope);
      return yield* open(track, options).pipe(
        Scope.provide(lifetime),
        Effect.onError((cause) =>
          Effect.andThen(Effect.sync(rollback), Scope.close(lifetime, Exit.failCause(cause))),
        ),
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
            events: [...session.events.filter((e) => e.type !== "recording"), ...states].sort(
              (a, b) => a.t - b.t,
            ),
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
    });
    return file;
  });
  return {
    controller,
    save,
    async probeLastFrame() {
      const root = (await capture?.probeLastFrame?.()) ?? 0;
      return Math.max(root, ...actors.map((actor) => actor.capture.lastFrameWallMs?.() ?? 0));
    },
    setWriting(on: boolean) {
      writing = on;
      for (const actor of actors) actor.capture.setWriting(on);
    },
  };
});
