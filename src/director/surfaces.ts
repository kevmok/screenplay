import { join } from "node:path";
import { Effect } from "effect";
import type { Browser } from "playwright";
import {
  NAME_HELPER_SCRIPT,
  SAME_TAB_SCRIPT,
  resolveStorageState,
  tryBrowser,
} from "../browser.js";
import { CaptureError, StepError } from "../errors.js";
import { LAYOUT_FILE } from "../layout-log.js";
import type { NativeAppHandle } from "../native/driver.js";
import { networkFixture } from "../privacy/har.js";
import { screencast } from "../runner/capture.js";
import { applyClean } from "../runner/clean.js";
import { layoutWriter } from "../runner/layout-writer.js";
import type { ActorOptions, StageOrchestrator, SurfaceTrack } from "../stage/types.js";
import type { CodeOptions } from "../surfaces/code-diff.js";
import type { TerminalConfig } from "../surfaces/config.js";
import { maskText } from "../surfaces/secret-mask.js";
import type { AppConfig, ScenarioConfig } from "../types.js";
import { instrumentBrowser } from "./browser.js";

type Common = Pick<ActorOptions, "label" | "color" | "viewport" | "secrets">;
export type BrowserSurface = { kind: "browser" } & ActorOptions;
export type TerminalSurface = Common & TerminalConfig & { kind: "terminal"; match?: RegExp };
export type CodeSurface = Common & CodeOptions & { kind: "code" };
export type NativeSurface = Common & { kind: "native"; app: AppConfig; required?: boolean };
export type SurfaceOptions = BrowserSurface | TerminalSurface | CodeSurface | NativeSurface;

export function producerConfig(base: ScenarioConfig, track: SurfaceTrack, options: SurfaceOptions) {
  let terminal = base.terminal ?? {};
  if (options.kind === "terminal") {
    const {
      kind: _kind,
      match: _match,
      label: _label,
      color: _color,
      viewport: _viewport,
      ...settings
    } = options;
    terminal = { ...terminal, ...settings, env: { ...terminal.env, ...settings.env } };
  } else if (options.secrets) terminal = { ...terminal, secrets: options.secrets };
  const inherited = base.terminal?.secrets;
  if (inherited && options.secrets) {
    terminal.secrets = {
      ...options.secrets,
      env: [...new Set([...(inherited.env ?? []), ...(options.secrets.env ?? [])])],
      literals: { ...inherited.literals, ...options.secrets.literals },
      regex: { ...inherited.regex, ...options.secrets.regex },
    };
  }
  const mask = maskText(terminal);
  track.label = mask(track.label ?? track.id);
  const cfg: ScenarioConfig = {
    ...base,
    terminal,
    viewport: track.viewport,
    frame: options.kind === "native" ? { ...base.frame, window: "native" } : base.frame,
    browser: {
      ...base.browser,
      storageState: undefined,
      userDataDir: undefined,
      colorScheme:
        options.kind === "browser"
          ? (options.colorScheme ?? base.browser.colorScheme)
          : base.browser.colorScheme,
    },
  };
  return { cfg, mask };
}

export const attachNative = Effect.fn("Director.attachNative")(function* (
  options: NativeSurface,
  base: ScenarioConfig,
  log: (message: string) => void,
) {
  // The native helper writes pixels directly. Never silently downgrade a pre-capture
  // text masking policy to post-render redaction.
  if (options.secrets || base.terminal?.secrets)
    return yield* new CaptureError({
      message: "Native window capture cannot apply pre-capture text masks.",
    });
  const { openNativeApp } = yield* Effect.promise(() => import("../native/driver.js"));
  return yield* openNativeApp(options.app, log);
});

const actorPage = Effect.fn("Director.actorPage")(function* (
  browser: Browser,
  cfg: ScenarioConfig,
  id: string,
  options: ActorOptions,
  log: (message: string) => void,
) {
  const { viewport } = cfg;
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
  return page;
});

interface Producer {
  stage: StageOrchestrator;
  track: SurfaceTrack;
  options: SurfaceOptions;
  cfg: ScenarioConfig;
  dir: string;
  browser?: Browser | null;
  native?: NativeAppHandle;
  recording: boolean;
  writing: boolean;
  log: (message: string) => void;
}

export const openProducer = Effect.fn("Director.openProducer")(function* ({
  stage,
  track,
  options,
  cfg,
  dir,
  browser,
  native,
  recording,
  writing,
  log,
}: Producer) {
  const frames = join(dir, "frames"),
    file = join(dir, LAYOUT_FILE);
  if (native) {
    const { nativeCapture } = yield* Effect.promise(() => import("../native/driver.js"));
    const { nativeLayoutWriter } = yield* Effect.promise(() => import("../native/session-ops.js"));
    const cast = recording ? yield* nativeCapture(native, frames, cfg.capture) : undefined;
    const layout = cast
      ? yield* nativeLayoutWriter(native, file, stage.now, cfg.viewport)
      : undefined;
    return { page: null, cast, layout };
  }
  if (!browser)
    return yield* new StepError({
      step: "surface",
      message: "Browser, terminal and code surfaces need a Chromium host.",
    });
  const page = yield* actorPage(
    browser,
    cfg,
    track.id,
    options.kind === "browser" ? options : {},
    log,
  );
  if (options.kind === "browser")
    yield* tryBrowser(() =>
      instrumentBrowser(
        page,
        cfg.terminal ?? {},
        (name, data) => stage.emit(name, { ...data, from: track.id }),
        options.correlationHeader,
      ),
    );
  // Map CDP stamps through the master's virtual offset ledger only when saving.
  const cast = recording
    ? yield* screencast(
        page,
        frames,
        { ...cfg.capture, pacing: "realtime" },
        { deferMapping: true, writing },
      )
    : undefined;
  const layout = cast ? yield* layoutWriter(page, file, stage.now, cfg.viewport) : undefined;
  return { page, cast, layout };
});
