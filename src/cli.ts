#!/usr/bin/env node
import { basename, join, resolve, dirname } from "node:path";
import { existsSync, writeFileSync, readFileSync, mkdirSync, statSync } from "node:fs";
import type { BrowserContext, Page } from "playwright";
import { NodeRuntime, NodeServices } from "@effect/platform-node";
import * as NodeWorkerPlatform from "@effect/platform-node/NodeWorker";
import {
  Cause,
  Console,
  Effect,
  Layer,
  Option,
  Predicate,
  Result,
  Runtime,
  Schema,
  SchemaTransformation,
} from "effect";
import {
  Argument,
  CliConfig,
  CliOutput,
  Command,
  Flag,
  GlobalFlag,
  TerminalCapabilities,
} from "effect/cli";
import type { CliError, HelpDoc } from "effect/cli";
import { resolveConfig, viewports } from "./config.js";
import {
  BrowserError,
  ConfigError,
  ScenarioLoadError,
  StepError,
  UsageError,
  failureText,
  messageOf,
} from "./errors.js";
import { Ffmpeg } from "./ffmpeg.js";
import { exportRequest, packageImport } from "./package-import.js";
import { packageRoot } from "./paths.js";
import { JournalRequest } from "./protocol.js";
import type { RoleTarget } from "./resolver.js";
import { ByteSize, decodeUserConfig } from "./schema/config.js";
import {
  LastWords,
  PlaywrightSignals,
  StoppedBy,
  secondSignal,
  signalExitCode,
  type LastWord,
} from "./signals.js";
import type { OutputConfig, UserScenarioConfig, ViewportConfig } from "./types.js";
import type { RenderResult } from "./compositor/render.js";
import { presetNames, presets, resolvePreset } from "./presets.js";

/*
 * Every command's work lives in modules that load Playwright, tsx or the renderer. They are
 * imported when a command runs, so `--version` and `--help` start in a few tens of milliseconds,
 * and `do` pays only for the session client. The bundle keeps those imports lazy (see
 * scripts/bundle.mjs).
 */

const PackageJson = Schema.Struct({
  name: Schema.String,
  version: Schema.String,
  description: Schema.String,
  engines: Schema.Struct({ node: Schema.String }),
});
const pkg = Schema.decodeUnknownSync(PackageJson)(
  JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")),
);
const log = (s: string) => console.error(s);

/** A flag's value as the handlers read it: an absent optional flag is undefined. */
type Plain<T> = {
  -readonly [K in keyof T]: T[K] extends Option.Option<infer A> ? A | undefined : T[K];
};
const plain = <T extends object>(o: T) =>
  Object.fromEntries(
    Object.entries(o).map(([k, v]) => [k, Option.isOption(v) ? Option.getOrUndefined(v) : v]),
  ) as Plain<T>;

/** `--config` JSON, checked against the config schema like any other config. */
const parseConfigFlag = Effect.fnUntraced(function* (
  json: string,
): Effect.fn.Return<UserScenarioConfig, ConfigError> {
  const parsed = yield* Effect.try({
    try: () => JSON.parse(json) as unknown,
    catch: (e) => new ConfigError({ message: `--config is not valid JSON: ${messageOf(e)}.` }),
  });
  return yield* decodeUserConfig(parsed, "--config");
});

const parseOverrides = Effect.fnUntraced(function* (o: {
  config?: string;
  width?: number;
  height?: number;
  fps?: number;
  autoZoom?: boolean;
  encoder?: OutputConfig["encoder"];
  codec?: OutputConfig["codec"];
  viewport?: Partial<ViewportConfig> & { width: number; height: number };
  dpr?: number;
  chromium?: string;
  headed?: boolean;
  state?: string;
  profile?: string;
}): Effect.fn.Return<UserScenarioConfig, ConfigError> {
  const c: UserScenarioConfig = o.config ? yield* parseConfigFlag(o.config) : {};
  c.output ??= {};
  c.viewport ??= {};
  c.browser ??= {};
  if (o.width) c.output.width = o.width;
  if (o.height) c.output.height = o.height;
  if (o.fps) c.output.fps = o.fps;
  if (o.encoder) c.output.encoder = o.encoder;
  if (o.autoZoom) c.zoom = { ...c.zoom, auto: true };
  if (o.codec) c.output.codec = o.codec;
  if (o.viewport) Object.assign(c.viewport, o.viewport);
  if (o.dpr) c.viewport.deviceScaleFactor = o.dpr;
  if (o.chromium) c.browser.executablePath = o.chromium;
  if (o.headed) c.browser.headless = false;
  if (o.state) c.browser.storageState = resolve(o.state);
  if (o.profile) c.browser.userDataDir = resolve(o.profile);
  return c;
});

// ---------------------------------------------------------------------------
// Flags
// ---------------------------------------------------------------------------

/** A flag that takes a value, such as `--out <dir>`. */
const value = (name: string, metavar: string, description: string, alias?: string) => {
  const f = Flag.String(name).pipe(
    Flag.withMetavar(metavar),
    Flag.withDescription(description),
    Flag.optional,
  );
  return alias ? Flag.withAlias(f, alias) : f;
};
/** A value flag with a default, shown in its help the way it always was. */
const valueOr = (
  name: string,
  metavar: string,
  description: string,
  fallback: string,
  alias?: string,
) => {
  const f = Flag.String(name).pipe(
    Flag.withMetavar(metavar),
    Flag.withDescription(`${description} (default: ${JSON.stringify(fallback)})`),
    Flag.withDefault(fallback),
  );
  return alias ? Flag.withAlias(f, alias) : f;
};
/**
 * A switch. It never takes the next word as its value, so in `wait-for --gone 1` the 1 is what
 * to wait for; `--gone=false` still turns it off.
 */
const on = (name: string, description: string) =>
  Flag.Boolean(name).pipe(
    Flag.withoutNegation,
    Flag.withOptionalValue("true"),
    Flag.withDescription(description),
    Flag.withDefault(false),
  );
/** `--no-<thing>`: turns off something that is on by default. */
const off = on;

/** A number as a flag is written: not "" or " ", which Number() reads as 0. */
const Numeral = Schema.Trimmed.check(Schema.isNonEmpty()).pipe(
  Schema.decodeTo(Schema.Finite, SchemaTransformation.numberFromString),
);

/** What a numeric flag takes, as its usage error says it. */
interface Numeric {
  readonly schema: Schema.Decoder<number>;
  readonly expected: string;
}
const Count: Numeric = {
  schema: Numeral.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(1)),
  expected: "a whole number, 1 or more",
};
const Positive: Numeric = {
  schema: Numeral.check(Schema.isGreaterThan(0)),
  expected: "a number above 0",
};
const Milliseconds: Numeric = {
  schema: Numeral.check(Schema.isGreaterThanOrEqualTo(0)),
  expected: "a number of milliseconds, 0 or more",
};
const Seconds: Numeric = {
  schema: Numeral.check(Schema.isGreaterThan(0)),
  expected: "a number of seconds above 0",
};
const Moment: Numeric = {
  schema: Numeral.check(Schema.isGreaterThanOrEqualTo(0)),
  expected: "a number of seconds, 0 or more",
};
const Port: Numeric = {
  schema: Numeral.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 65535 })),
  expected: "a port number from 1 to 65535",
};

/**
 * A flag that takes a number, such as `--nth <n>`. A value that is not one is a usage error that
 * names the flag and the value: passed on as NaN, it would stop a step at once and blame the page.
 */
const numeric = (name: string, metavar: string, description: string, kind: Numeric) =>
  Flag.String(name).pipe(
    Flag.withMetavar(metavar),
    Flag.withDescription(description),
    Flag.filterMap(Schema.decodeUnknownOption(kind.schema), () => kind.expected),
  );

/** `--viewport 1920x1080`, as a width and a height, or `phone` or `tablet` for a mobile take. */
const viewport = Flag.String("viewport").pipe(
  Flag.withMetavar("WxH"),
  Flag.withDescription(
    "browser viewport, e.g. 1920x1080, or phone (390x844 at 3x, mobile, touch) or tablet (820x1180 at 2x)",
  ),
  Flag.filterMap(
    (wxh): Option.Option<Partial<ViewportConfig> & { width: number; height: number }> =>
      Object.hasOwn(viewports, wxh)
        ? Option.some({ ...viewports[wxh as keyof typeof viewports] })
        : Option.map(
            Schema.decodeUnknownOption(Schema.Tuple([Count.schema, Count.schema]))(wxh.split("x")),
            ([width, height]) => ({ width, height }),
          ),
    () => "a width and a height in pixels, e.g. 1920x1080, or phone or tablet",
  ),
  Flag.optional,
);

const shared = {
  config: value("config", "json", "JSON config overrides", "c"),
  viewport,
  dpr: numeric("dpr", "n", "device scale factor (2 = retina)", Positive).pipe(Flag.optional),
  width: numeric("width", "px", "output width", Count).pipe(Flag.optional),
  height: numeric("height", "px", "output height", Count).pipe(Flag.optional),
  fps: numeric("fps", "n", "output frame rate (a GIF uses output.gif.fps)", Positive).pipe(
    Flag.optional,
  ),
  chromium: value("chromium", "path", "Chromium/Chrome executable to use"),
  headed: on("headed", "show the browser window"),
  state: value("state", "file", "Playwright storage state file (cookies, localStorage, IndexedDB)"),
  profile: value("profile", "dir", "persistent Chromium user data dir"),
};

const autoZoomFlag = on("auto-zoom", "zoom automatically onto clicks and typing targets");

const brandFlag = value(
  "brand",
  "name",
  "brand kit name from screenplay.config.ts or screenplay.brand.json",
);

const themesFlag = value(
  "themes",
  "list",
  'capture paired color schemes into one bundle (e.g. "light,dark")',
);

const codecFlag = Flag.Literals("codec", ["h264", "hevc"]).pipe(
  Flag.withMetavar("h264|hevc"),
  Flag.withDescription("MP4 video codec, h264 (default) or hevc (H.265)"),
  Flag.optional,
);

/** `--encoder`, for the commands that write a video. */
const encoderFlag = Flag.Literals("encoder", ["auto", "videotoolbox", "x264"]).pipe(
  Flag.withMetavar("name"),
  Flag.withDescription(
    "MP4 encoder, auto (hardware when available), videotoolbox, or x264 for software encoding (libx265 for HEVC)",
  ),
  Flag.optional,
);

/** `--preset name` or `--preset name=file`, as often as wanted: one output each. */
const presetFlag = (what: string) =>
  Flag.String("preset").pipe(
    Flag.withMetavar("name[=file]"),
    Flag.withDescription(
      `${what} with a preset's size and format, named <take>/<name>.<format> unless =file names it. Repeatable. Presets: ${presetNames.join(", ")}`,
    ),
    Flag.atLeast(0),
  );

const pluginFlag = Flag.String("plugin").pipe(
  Flag.withMetavar("path"),
  Flag.withDescription("load a screenplay plugin module (.ts/.js/.mjs). Repeatable"),
  Flag.atLeast(0),
);

const renderFormatFlag = Flag.String("format").pipe(
  Flag.withMetavar("format"),
  Flag.withDescription(
    "output format: mp4, webm, gif, webp, tour, mdx, md, player, or a registered exporter plugin name",
  ),
  Flag.optional,
);

const parsePresets = Effect.fnUntraced(function* (
  flags: ReadonlyArray<string>,
  pluginPaths: ReadonlyArray<string> = [],
): Effect.fn.Return<Array<{ preset?: string; file?: string }>, UsageError> {
  const { defaultPluginRegistry } = yield* Effect.promise(() => import("./plugins/registry.js"));
  const registry = pluginPaths.length ? defaultPluginRegistry.clone() : defaultPluginRegistry;
  for (const p of pluginPaths) {
    yield* registry
      .loadModuleEffect(p)
      .pipe(Effect.mapError((e) => new UsageError({ message: e.message })));
  }
  const specs: Array<{ preset?: string; file?: string }> = [];
  for (const flag of flags) {
    const at = flag.indexOf("=");
    const name = (at < 0 ? flag : flag.slice(0, at)).trim();
    if (!resolvePreset(name, registry))
      return yield* new UsageError({
        message: `No preset named "${name}". The built-in presets: ${presetNames.map((n) => `${n} (${presets[n].description})`).join("; ")}.`,
      });
    specs.push(at < 0 ? { preset: name } : { preset: name, file: flag.slice(at + 1) });
  }
  return specs;
});

/** A render's result as the CLI prints it: the first file as before, and every file when there are several. */
const renderedJson = (res: RenderResult) => ({
  video: res.outFile,
  keyframes: res.contactSheet,
  durationMs: res.durationMs,
  ...(res.outputs.length > 1
    ? {
        outputs: res.outputs.map((o) => ({
          video: o.file,
          keyframes: o.contactSheet,
          preset: o.preset,
          size: `${o.width}x${o.height}`,
          fps: o.fps,
          bytes: o.bytes,
        })),
      }
    : res.outputs.length
      ? { bytes: res.outputs[0].bytes }
      : {}),
  ...(res.subtitles.length ? { subtitles: res.subtitles } : {}),
  // Numbered and timed as edits name them, so a wrong zoom, caption, spotlight or callout is fixed at render time.
  ...(res.temporal && { temporal: res.temporal }),
  ...(res.zooms.length ? { zooms: res.zooms } : {}),
  ...(res.captions.length ? { captions: res.captions } : {}),
  ...(res.spotlights.length ? { spotlights: res.spotlights } : {}),
  ...(res.callouts.length ? { callouts: res.callouts } : {}),
  ...(res.timeline.length ? { timeline: res.timeline } : {}),
  // A take recorded in chapters: where each starts in the video, and the YouTube list.
  ...(res.chapters ? { chapters: res.chapters, youtube: res.youtube } : {}),
});

const scenarioLogin = value(
  "scenario",
  "file",
  "when no session is running, start one with this scenario's browser config and login setup",
);

/**
 * A command. A failure prints what went wrong and where (`failureText`), as the CLI always has,
 * and exits 1. Ctrl-C interrupts it, so whatever it holds is closed and saved by the finalizers
 * of what it ran; the take says so itself, and `runMain` exits 130.
 */
function command<const Name extends string, const C extends Command.Command.Config, E, R>(
  name: Name,
  description: string,
  config: C,
  run: (o: Plain<Command.Command.Config.Infer<C>>) => Effect.Effect<void, E, R>,
) {
  return Command.make(name, config, (o) =>
    run(plain(o as object) as Plain<Command.Command.Config.Infer<C>>).pipe(
      Effect.tapCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : Effect.sync(() => console.error(failureText(Cause.squash(cause)))),
      ),
    ),
  ).pipe(Command.withDescription(description));
}

/** A Playwright wait that ran out of time, as opposed to one the browser broke off. */
const timedOut = (e: BrowserError) => Predicate.isError(e.cause) && e.cause.name === "TimeoutError";

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

const sanitizeFlag = on(
  "sanitize-take",
  "permanently mask the take's source frames and scrub layout names",
);
const sanitizeDirectory = Effect.fnUntraced(function* (dir: string) {
  const { sanitize } = yield* Effect.promise(() => import("./privacy/audit.js"));
  return yield* sanitize(dir);
});

const record = command(
  "record",
  "Run a scenario, capture it, and (by default) render the final video",
  {
    scenario: Argument.String("scenario").pipe(Argument.withDescription("scenario .ts/.js file")),
    ...shared,
    encoder: encoderFlag,
    autoZoom: autoZoomFlag,
    codec: codecFlag,
    brand: brandFlag,
    themes: themesFlag,
    out: value("out", "dir", "output directory", "o"),
    preset: presetFlag("after the take's own video, also write a file"),
    draft: on(
      "draft",
      "render a quick draft instead of the video: <take>/draft.mp4, half size, at most 30 fps, no motion blur",
    ),
    sanitizeTake: sanitizeFlag,
    noRender: off(
      "no-render",
      "only capture raw frames + manifest; render later with `screenplay render`",
    ),
    noContactSheet: off("no-contact-sheet", "skip the keyframe sheet"),
    noSession: off("no-session", "launch a fresh browser instead of a tab of the running session"),
    chapter: Flag.String("chapter").pipe(
      Flag.withMetavar("name|n"),
      Flag.withDescription(
        "in a scenario with chapters, record only this chapter and keep the take's others. Repeatable. The take is -o, or the newest take of the scenario in recordings/",
      ),
      Flag.atLeast(0),
    ),
    from: value(
      "from",
      "name|n",
      "in a scenario with chapters, record this chapter and every one after it, and keep the ones before",
    ),
    fromStep: value(
      "from-step",
      "name|index",
      "restore a matching checkpoint from <take>/.capture-cache/ (or fast-replay prefix off-camera) and record only the suffix",
    ),
    locale: value(
      "locale",
      "tag",
      "active BCP 47 locale for catalog key resolution (`t()`) and browser locale",
    ),
  },
  (o) =>
    Effect.gen(function* () {
      const [{ importScenario }, runner, { render }, { latestTake }, i18n] = yield* Effect.promise(
        () =>
          Promise.all([
            import("./load-scenario.js"),
            import("./runner/index.js"),
            import("./compositor/render.js"),
            import("./runner/chapters.js"),
            import("./i18n/catalog.js"),
          ]),
      );
      const file = o.scenario;
      const scenario = yield* importScenario(file);
      const rawOverrides = yield* parseOverrides(o);
      if (o.locale) {
        rawOverrides.browser = { ...rawOverrides.browser, locale: i18n.normalizeLocale(o.locale) };
        const catalogSource = rawOverrides.i18n?.catalog ?? scenario.config.i18n?.catalog;
        const catalog = yield* i18n.loadCatalog(catalogSource, dirname(resolve(file)));
        i18n.setActiveLocale({
          locale: o.locale,
          defaultLocale: rawOverrides.i18n?.defaultLocale ?? scenario.config.i18n?.defaultLocale,
          catalog,
        });
      }
      const brandMod = yield* Effect.promise(() => import("./brand/brand-config.js"));
      const requestedBrand = o.brand ?? scenario.config.brand;
      const brand = yield* brandMod.loadBrandFor(dirname(resolve(file)), requestedBrand);
      const dualMod = yield* Effect.promise(() => import("./brand/dual-theme.js"));
      const themes =
        o.themes !== undefined
          ? yield* dualMod.parseThemesFlag(o.themes)
          : scenario.config.themes?.length
            ? scenario.config.themes
            : null;
      const outputs = yield* parsePresets(o.preset);
      // Said before the take, not after it.
      if (o.draft && outputs.length)
        return yield* new UsageError({
          message:
            "A draft is one file, so --draft takes no --preset. Render the presets without --draft.",
        });
      const chapters =
        o.chapter.length || o.from !== undefined ? { only: o.chapter, from: o.from } : undefined;
      let outDir = o.out ?? runner.defaultOutDir(file, scenario.config.name);
      if (themes && themes.length > 0 && !chapters) {
        const takeName = scenario.config.name ?? basename(file).replace(/\.[^.]+$/, "");
        const variants: import("./brand/dual-theme.js").DualThemeBundleEntry[] = [];
        const allWarnings: string[] = [];
        let width: number | undefined;
        let height: number | undefined;
        for (const scheme of themes) {
          const schemeDir = join(outDir, scheme);
          const schemeOverrides = dualMod.buildSchemeVariantConfig(scheme, {
            base: rawOverrides,
            brand,
            name: takeName,
          });
          log(`Recording "${scheme}" variant into ${schemeDir}`);
          const rec = yield* runner.record(scenario, {
            outDir: schemeDir,
            config: schemeOverrides,
            log,
            session: !o.noSession,
            scenarioFile: file,
            ...(o.fromStep !== undefined ? { fromStep: o.fromStep } : {}),
          });
          if (o.sanitizeTake) yield* sanitizeDirectory(rec.outDir);
          allWarnings.push(...rec.warnings.map((w) => `[${scheme}] ${w}`));
          let videoFile: string | undefined;
          let contactSheet: string | undefined;
          if (!o.noRender) {
            videoFile = dualMod.dualThemeVideoPath(outDir, takeName, scheme);
            const res = yield* render({
              recordingDir: rec.outDir,
              outFile: videoFile,
              draft: o.draft || undefined,
              contactSheet: !o.noContactSheet,
              log,
              onProgress: progress,
            });
            videoFile = res.outFile;
            contactSheet = res.contactSheet;
            width = res.outputs[0]?.width ?? width;
            height = res.outputs[0]?.height ?? height;
            allWarnings.push(...res.warnings.map((w) => `[${scheme}] ${w}`));
          }
          variants.push({
            scheme,
            dir: rec.outDir,
            manifest: rec.manifestPath,
            ...(videoFile ? { video: videoFile } : {}),
            ...(contactSheet ? { contactSheet } : {}),
            ...(schemeOverrides.frame?.logo && typeof schemeOverrides.frame.logo === "string"
              ? { logo: schemeOverrides.frame.logo }
              : {}),
            windowDark:
              typeof schemeOverrides.frame?.window === "object"
                ? !!schemeOverrides.frame.window.dark
                : scheme === "dark",
          });
        }
        const { bundlePath, htmlPath } = dualMod.writeDualThemeBundle(outDir, {
          name: takeName,
          brand: brand?.name,
          variants,
          width,
          height,
        });
        console.log(
          JSON.stringify(
            {
              outDir: resolve(outDir),
              bundle: bundlePath,
              htmlSnippet: htmlPath,
              ...(brand ? { brand: brand.name } : {}),
              variants,
              ...warn(allWarnings),
            },
            null,
            2,
          ),
        );
        return;
      }
      const schemeForBrand =
        rawOverrides.browser?.colorScheme ?? scenario.config.browser?.colorScheme ?? "dark";
      const overrides: UserScenarioConfig = brand
        ? {
            ...brandMod.brandKitToConfig(brand, schemeForBrand),
            ...rawOverrides,
            frame: {
              ...brandMod.brandKitToConfig(brand, schemeForBrand).frame,
              ...rawOverrides.frame,
            },
            theme: {
              ...brandMod.brandKitToConfig(brand, schemeForBrand).theme,
              ...rawOverrides.theme,
            },
          }
        : rawOverrides;
      if (chapters && !o.out) {
        // Re-recording a chapter adds to a take, so it goes into the newest one of this scenario.
        const name = scenario.config.name ?? basename(file).replace(/\.[^.]+$/, "");
        const newest = latestTake(name);
        if (!newest)
          return yield* new UsageError({
            message: `--chapter and --from record into a take recorded in chapters, and recordings/ has none of "${name}". Record every chapter first: screenplay record ${file}, or name the take with -o.`,
          });
        outDir = newest;
        log(`Recording into ${outDir}, the newest take of ${name} (-o picks another)`);
      }
      const rec = yield* runner.record(scenario, {
        outDir,
        config: overrides,
        log,
        session: !o.noSession,
        chapters,
        scenarioFile: file,
        ...(o.fromStep !== undefined ? { fromStep: o.fromStep } : {}),
      });
      if (o.sanitizeTake) yield* sanitizeDirectory(rec.outDir);
      // A take in chapters lists each chapter recorded this time with its own step sheet.
      const sheets = rec.chapters?.map((c) => ({
        chapter: c.chapter,
        name: c.name,
        steps: c.stepSheet,
        frames: c.frames,
      }));
      if (!o.noRender) {
        // The overrides are already in manifest.config, so passing them again would only save a duplicate look.
        // With presets, the take's own files come first, then one file per preset.
        const res = yield* render({
          recordingDir: rec.outDir,
          outputs: outputs.length ? [...(scenario.config.outputs ?? [{}]), ...outputs] : undefined,
          draft: o.draft || undefined,
          contactSheet: !o.noContactSheet,
          locale: o.locale,
          log,
          onProgress: progress,
        });
        const { video, keyframes, chapters: starts, ...rest } = renderedJson(res);
        const listed = starts?.map((c) => ({
          ...c,
          ...sheets?.find((r) => r.chapter === c.chapter),
        }));
        console.log(
          JSON.stringify(
            {
              outDir: rec.outDir,
              video,
              steps: sheets ? undefined : rec.stepSheet,
              keyframes,
              ...(listed ? { chapters: listed } : {}),
              ...rest,
              ...warn([...rec.warnings, ...res.warnings]),
            },
            null,
            2,
          ),
        );
      } else if (sheets) {
        console.log(
          JSON.stringify(
            { outDir: rec.outDir, take: rec.manifestPath, chapters: sheets, ...warn(rec.warnings) },
            null,
            2,
          ),
        );
      } else {
        console.log(
          JSON.stringify(
            {
              outDir: rec.outDir,
              manifest: rec.manifestPath,
              steps: rec.stepSheet,
              frames: rec.manifest.frames.length,
              ...warn(rec.warnings),
            },
            null,
            2,
          ),
        );
      }
    }),
);

/** Warnings go in the JSON result only when there are some. */
const warn = (w: string[]) => (w.length ? { warnings: w } : {});

const sessionStart = command(
  "start",
  "Launch the session browser and log in once, or attach to an Electron or native desktop app (spawns a detached daemon)",
  {
    scenario: value("scenario", "file", "reuse this scenario's config and explore.setup for login"),
    app: value(
      "app",
      "app",
      "rehearse a desktop app instead of a web page: an Electron .app/.exe (launched hidden), or a native app's .app/.exe, macOS bundleId, or running app name",
    ),
    appArg: Flag.String("app-arg").pipe(
      Flag.withMetavar("arg"),
      Flag.withDescription(
        "with --app, an argument for an Electron app, such as a folder to open; {profile} is the session's profile folder. Repeatable",
      ),
      Flag.atLeast(0),
    ),
    driver: value("driver", "mode", 'with --app: "auto" (default), "electron", or "native"'),
    cua: on(
      "cua",
      "with a native macOS app, opt in to Cua Driver routes (for menu items disabled in the background)",
    ),
    config: value("config", "json", "JSON config overrides, such as an app's args or the viewport"),
    viewport,
    url: value("url", "url", "page to open after setup"),
    port: numeric(
      "port",
      "n",
      "CDP debug port (or SCREENPLAY_SESSION_PORT), defaults to a port per workspace",
      Port,
    ).pipe(Flag.optional),
    profile: value(
      "profile",
      "dir",
      'persistent Chromium user data dir (default: "/tmp/screenplay-session", or "/tmp/screenplay-session-<port>" on another port)',
    ),
    headed: on("headed", "show the browser window"),
  },
  (o) =>
    Effect.gen(function* () {
      const store = yield* Effect.promise(() => import("./runner/session-store.js"));
      const existing = yield* store.currentSession();
      if (existing && (yield* store.isSessionAlive(existing))) {
        console.log(JSON.stringify({ status: "already-running", ...existing }, null, 2));
        return;
      }
      const { importScenario } = yield* Effect.promise(() => import("./load-scenario.js"));
      const scenario = o.scenario ? yield* importScenario(o.scenario) : undefined;
      if (o.appArg.length && !o.app && !scenario?.config.app)
        return yield* new UsageError({
          message: "--app-arg passes an argument to an app: name the app with --app <path>.",
        });
      if (o.driver && o.driver !== "auto" && o.driver !== "electron" && o.driver !== "native")
        return yield* new UsageError({
          message: `--driver must be "auto", "electron" or "native" (got ${JSON.stringify(o.driver)}).`,
        });
      const { appConfigFromArg } = yield* Effect.promise(() => import("./native/driver.js"));
      const cliApp = o.app
        ? appConfigFromArg(o.app, {
            driver: o.driver as "auto" | "electron" | "native" | undefined,
            cua: o.cua || undefined,
            args: o.appArg,
          })
        : undefined;
      // `--config '{"app":{"args":[…]}}'` beside `--app <app>`: merge before schema validation.
      const withApp = (text: string, merged: Record<string, unknown>) => {
        try {
          const json = JSON.parse(text) as Record<string, unknown>;
          const given = Predicate.isObject(json.app) ? json.app : {};
          return JSON.stringify({ ...json, app: { ...given, ...merged } });
        } catch {
          return text;
        }
      };
      const config =
        cliApp && o.config ? withApp(o.config, cliApp as Record<string, unknown>) : o.config;
      const overrides = yield* parseOverrides({ config, viewport: o.viewport });
      const app: UserScenarioConfig = cliApp
        ? {
            app: {
              ...scenario?.config.app,
              ...cliApp,
            },
          }
        : scenario?.config.app && (o.appArg.length || o.driver || o.cua)
          ? {
              app: {
                ...scenario.config.app,
                ...(o.appArg.length ? { args: [...o.appArg] } : {}),
                ...(o.driver ? { driver: o.driver as "auto" | "electron" | "native" } : {}),
                ...(o.cua ? { cua: true } : {}),
              },
            }
          : {};
      const { pid } = yield* store.startDaemon({
        port: o.port ?? store.sessionPort(),
        userDataDir: resolve(o.profile ?? store.profileFor(o.port ?? store.sessionPort())),
        url: o.url,
        setup: o.scenario ? resolve(o.scenario) : undefined,
        config: resolveConfig(scenario?.config, overrides, app, {
          browser: { headless: !o.headed },
        }),
        log,
      });
      const info = yield* store.awaitSession(pid);
      if (info.setupError) {
        console.log(JSON.stringify({ status: "started-but-login-failed", ...info }, null, 2));
        process.exitCode = 1;
        return;
      }
      console.log(JSON.stringify({ status: "started", ...info }, null, 2));
    }),
);

const sessionStatus = command(
  "status",
  "Report whether a session is running and where it is",
  {},
  () =>
    Effect.gen(function* () {
      const store = yield* Effect.promise(() => import("./runner/session-store.js"));
      const info = yield* store.currentSession();
      if (!info) return console.log(JSON.stringify({ status: "none" }, null, 2));
      const alive = yield* store.isSessionAlive(info);
      console.log(JSON.stringify({ status: alive ? "running" : "stale", ...info }, null, 2));
    }),
);

const sessionStop = command("stop", "Stop the session browser", {}, () =>
  Effect.gen(function* () {
    const store = yield* Effect.promise(() => import("./runner/session-store.js"));
    const info = yield* store.currentSession();
    store.clearScriptState();
    if (!info) return console.log(JSON.stringify({ status: "none" }, null, 2));
    yield* store.stopDaemon(info.pid, info.controlPort);
    store.clearSession();
    console.log(JSON.stringify({ status: "stopped", pid: info.pid }, null, 2));
  }),
);

/** Print a daemon reply; a failed step is a failed command. */
function printReply(reply: { ok: boolean; lines: string[] }) {
  console.log(reply.lines.filter(Boolean).join("\n"));
  if (!reply.ok) process.exitCode = 1;
}

const doCmd = command(
  "do",
  'Act in the live session and see what changed: goto, click, dblclick, right-click, drag, type, select, upload, press, hover, scroll, scroll-to, wait-for, wait-url, wait, zoom, zoom-out, spotlight, spotlight-off, caption, say, sound, redact, unredact, callout, callout-off, and lapse, trim and end around a group of steps. In an app\'s session, menu "File > Save" picks from its native menus',
  {
    verb: Argument.String("verb").pipe(Argument.withDescription("what to do")),
    args: Argument.String("args").pipe(
      Argument.withDescription(
        'the target in plain words ("new project"), then any text. Also role:name, text=…, css=…, or x,y',
      ),
      Argument.variadic(),
    ),
    role: value("role", "role", "only consider elements with this ARIA role"),
    nth: numeric("nth", "n", "pick the n-th of several equally good matches", Count).pipe(
      Flag.optional,
    ),
    timeout: numeric(
      "timeout",
      "ms",
      'for wait-for and wait-url (default: "30000")',
      Milliseconds,
    ).pipe(Flag.withDefault(30000)),
    gone: on("gone", "wait-for: wait until it disappears"),
    scenario: scenarioLogin,
  },
  (o) =>
    Effect.gen(function* () {
      const store = yield* Effect.promise(() => import("./runner/session-store.js"));
      const verb = o.verb;
      const isWait = verb === "wait-for" || verb === "wait-url";
      const info = yield* store.ensureSessionInfo({ scenario: o.scenario, log });
      // An upload's files are read from here, wherever the session was started.
      const args = verb === "upload" ? o.args.map((a, i) => (i === 0 ? a : resolve(a))) : o.args;
      printReply(
        yield* store.sessionCommand(info, (daemon) =>
          daemon.Do({
            verb,
            args,
            role: o.role,
            nth: o.nth,
            gone: o.gone || undefined,
            timeout: isWait ? o.timeout : undefined,
          }),
        ),
      );
    }),
);

const run = command(
  "run",
  "Run several steps as one script against the live session: the body of an async function, in JavaScript or TypeScript, with `s` (one method per `do` verb, plus look, find and findAll, which return the page as data), `console` and `sleep`. Prints one line per step, what the script printed, and the page at the end",
  {
    file: Argument.String("file").pipe(
      Argument.withDescription("script file; - or nothing reads it from stdin"),
      Argument.optional,
    ),
    timeout: valueOr("timeout", "ms", "give up on the script once it has run this long", "120000"),
    scenario: scenarioLogin,
  },
  (o) =>
    Effect.gen(function* () {
      const { Rehearsal, runBudget, runCode } = yield* Effect.promise(
        () => import("./code-mode/run.js"),
      );
      const timeoutMs = yield* runBudget(o.timeout, "--timeout");
      const file = o.file;
      const code =
        file && file !== "-"
          ? yield* Effect.try({
              try: () => readFileSync(resolve(file), "utf8"),
              // A script that is not there is a slip in the command: one line, not a stack.
              catch: (e) =>
                new UsageError({
                  message:
                    Predicate.hasProperty(e, "code") && e.code === "ENOENT"
                      ? `No such file: ${file}`
                      : `Cannot read ${file}: ${messageOf(e)}`,
                }),
            })
          : yield* readStdin;
      const store = yield* Effect.promise(() => import("./runner/session-store.js"));
      const info = yield* store.ensureSessionInfo({ scenario: o.scenario, log });
      printReply(yield* runCode(code, { timeoutMs }).pipe(Effect.provide(Rehearsal.layer(info))));
    }),
);

const readStdin = Effect.gen(function* () {
  if (process.stdin.isTTY)
    return yield* new UsageError({
      message:
        "screenplay run reads the script from a file or from stdin. Pass a file, or pipe the script in: screenplay run - < steps.ts",
    });
  return yield* Effect.promise(async () => {
    let text = "";
    for await (const chunk of process.stdin) text += chunk;
    return text;
  });
});

const look = command(
  "look",
  "Show the session's page: every element on screen numbered and grouped by region, plus a screenshot with the same numbers drawn on it",
  {
    role: value("role", "role", "only this ARIA role"),
    filter: value("filter", "text", "only names containing this text"),
    all: on("all", "also list what is scrolled off screen, not only its headings"),
    scenario: scenarioLogin,
  },
  (o) =>
    Effect.gen(function* () {
      const store = yield* Effect.promise(() => import("./runner/session-store.js"));
      const info = yield* store.ensureSessionInfo({ scenario: o.scenario, log });
      printReply(
        yield* store.sessionCommand(info, (daemon) =>
          daemon.Look({ role: o.role, filter: o.filter, all: o.all || undefined }),
        ),
      );
    }),
);

const mark = command(
  "mark",
  "Name a beat in the journal. `screenplay mark setup`: unrecorded setup begins. `screenplay mark start`: the recording begins. Everything before either was looking around",
  { name: Argument.String("name") },
  (o) =>
    Effect.gen(function* () {
      const store = yield* Effect.promise(() => import("./runner/session-store.js"));
      const info = yield* store.ensureSessionInfo({ log });
      printReply(
        yield* store.sessionCommand(info, (daemon) => daemon.Do({ verb: "mark", args: [o.name] })),
      );
    }),
);

/** "3 5-8" -> [3,5,6,7,8] */
const parseIds = Effect.fnUntraced(function* (
  parts: ReadonlyArray<string>,
): Effect.fn.Return<number[], UsageError> {
  const ids: number[] = [];
  for (const part of parts.flatMap((p) => p.split(","))) {
    const m = /^#?(\d+)(?:-#?(\d+))?$/.exec(part.trim());
    if (!m) return yield* new UsageError({ message: `Not a step id or range: ${part}` });
    for (let i = Number(m[1]); i <= Number(m[2] ?? m[1]); i++) ids.push(i);
  }
  return ids;
});

const journal = command(
  "journal",
  "Show the steps taken with `screenplay do` and which of them will be exported. Detours are left out automatically",
  {
    action: Argument.String("action").pipe(
      Argument.withDescription("drop | keep | setup | clear"),
      Argument.optional,
    ),
    ids: Argument.String("ids").pipe(
      Argument.withDescription("step ids or ranges, e.g. 5-8"),
      Argument.variadic(),
    ),
  },
  (o) =>
    Effect.gen(function* () {
      const request = yield* Schema.decodeUnknownEffect(JournalRequest)({
        action: o.action,
        ids: yield* parseIds(o.ids),
      }).pipe(
        Effect.mapError(
          () =>
            new UsageError({ message: "Use: screenplay journal [drop|keep|setup <ids>] [clear]" }),
        ),
      );
      const store = yield* Effect.promise(() => import("./runner/session-store.js"));
      const info = yield* store.ensureSessionInfo({ log });
      printReply(yield* store.sessionCommand(info, (daemon) => daemon.Journal(request)));
    }),
);

const sessionExport = command(
  "export",
  "Write the kept journal steps as a scenario, after replaying them in a fresh tab to prove the path holds",
  {
    file: Argument.String("file").pipe(Argument.withDescription("scenario file to write")),
    name: value("name", "name", "scenario name"),
    from: value(
      "from",
      "scenario",
      "inherit config and login setup from this scenario (defaults to the one the session started with)",
    ),
    noVerify: off("no-verify", "skip the replay"),
    force: on(
      "force",
      "overwrite the whole file, even if it was hand-written or its steps were edited",
    ),
  },
  (o) =>
    Effect.gen(function* () {
      const store = yield* Effect.promise(() => import("./runner/session-store.js"));
      const file = o.file;
      const info = yield* store.ensureSessionInfo({ log });
      printReply(
        yield* store.sessionCommand(info, (daemon) =>
          daemon.Export(
            exportRequest({
              file,
              name: o.name,
              from: o.from,
              verify: !o.noVerify,
              force: o.force || undefined,
            }),
          ),
        ),
      );
    }),
);

const sessionCmd = Command.make("session").pipe(
  Command.withDescription(
    "Keep one logged-in browser alive so explore/find/act attach instead of relaunching",
  ),
  Command.withSubcommands([sessionStart, sessionStatus, sessionStop, sessionExport]),
);

const find = command(
  "find",
  "List elements matching a role and name on a page (no scenario needed)",
  {
    url: Argument.String("url").pipe(
      Argument.withDescription(
        "page to inspect; with --scenario, a path relative to the scenario's baseUrl",
      ),
    ),
    role: Flag.String("role").pipe(
      Flag.withMetavar("role"),
      Flag.withDescription("ARIA role, e.g. button, link, textbox, heading"),
    ),
    name: value("name", "text", "accessible name; omit to list every element with that role"),
    scenario: value(
      "scenario",
      "file",
      "reuse a scenario's config, baseUrl and login setup before searching",
    ),
    base: value("base", "url", "base URL for relative navigation"),
    waitFor: value("wait-for", "selector", "wait for this selector before searching"),
    settle: numeric("settle", "ms", "extra settle time after load", Milliseconds).pipe(
      Flag.optional,
    ),
    within: value("within", "selector", "scope the search to a container"),
    state: value(
      "state",
      "file",
      "Playwright storage state file (cookies, localStorage, IndexedDB)",
    ),
    profile: value("profile", "dir", "persistent Chromium user data dir"),
    noSession: off("no-session", "ignore a running screenplay session and launch a fresh browser"),
  },
  (o) =>
    Effect.gen(function* () {
      const store = yield* Effect.promise(() => import("./runner/session-store.js"));
      const { acquireBrowser, acquireSessionBrowser, tabOfTarget, tryBrowser } =
        yield* Effect.promise(() => import("./browser.js"));
      const url = o.url;
      let config = resolveConfig(yield* parseOverrides(o));
      let base = o.base ?? "";
      let setup: ((page: Page) => Promise<void>) | undefined;

      // Reusing a scenario is what makes this usable against a logged-in app: the scenario
      // already knows how to log in, so no storage state file is needed.
      if (o.scenario) {
        const { importScenario } = yield* Effect.promise(() => import("./load-scenario.js"));
        const scenario = yield* importScenario(o.scenario);
        config = resolveConfig(scenario.config, yield* parseOverrides(o));
        base = scenario.explore?.baseUrl ?? base;
        setup = scenario.explore?.setup;
      }

      const session = yield* store.currentSession();
      const useSession = !o.noSession && session !== null && (yield* store.isSessionAlive(session));
      // A live session already knows its origin, so a path needs no --base. A session URL that
      // does not parse (about:blank) knows no origin, which the check below reports.
      if (!base && useSession && session?.url && URL.canParse(session.url))
        base = new URL(session.url).origin;

      // An app's window is searched as it is: it has no address to go to.
      const inApp = useSession && !!session?.app;
      if (inApp && url !== "." && url !== "auto")
        return yield* new UsageError({
          message: `The session runs ${session!.app!.name}: pass . to search its window as it is.`,
        });
      const target = /^https?:/.test(url) ? url : `${base}${url}`;
      if (!inApp && !/^https?:/.test(target)) {
        return yield* new UsageError({
          message:
            "Pass --base <url>, --scenario <file> with a baseUrl, a full URL, or start a session with an --url.",
        });
      }
      yield* Effect.scoped(
        Effect.gen(function* () {
          const { context } = useSession
            ? yield* acquireSessionBrowser(session!.port, config.browser)
            : yield* acquireBrowser(config.browser, config.viewport, log);
          const appWindow = inApp ? yield* tabOfTarget(context, session!.app!.target) : undefined;
          if (inApp && !appWindow)
            return yield* new BrowserError({
              message: `The session's ${session!.app!.name} window is gone. \`screenplay session stop\`, then start it again.`,
            });
          const page =
            appWindow ?? context.pages()[0] ?? (yield* tryBrowser(() => context.newPage()));
          if (setup && !useSession) {
            const login = setup;
            yield* Effect.tryPromise({
              try: () => login(page),
              catch: (cause) =>
                new StepError({ step: "explore.setup", message: messageOf(cause), cause }),
            });
          }
          if (!inApp) {
            yield* tryBrowser(() => page.goto(target, { waitUntil: "domcontentloaded" }));
            // A page that keeps polling never goes idle; searching it as it is beats failing.
            yield* tryBrowser(() => page.waitForLoadState("networkidle", { timeout: 20000 })).pipe(
              Effect.catchIf(timedOut, () => Effect.void),
            );
          }
          const waitFor = o.waitFor;
          if (waitFor)
            yield* tryBrowser(() => page.locator(waitFor).first().waitFor({ state: "visible" }));
          const settle = o.settle;
          if (settle) yield* tryBrowser(() => page.waitForTimeout(settle));
          const name = o.name ? new RegExp(o.name, "i") : undefined;
          const { findAllRoleTargetsEffect } = yield* Effect.promise(() => import("./resolver.js"));
          // No name lists every element with the role.
          const matches = yield* findAllRoleTargetsEffect(page, {
            role: o.role,
            name,
            within: o.within,
          } as RoleTarget);
          // Matches without a box are not on screen; listing them as x:-1 only misleads.
          const visible = matches.filter((m) => m.width > 0 && m.height > 0);
          console.log(
            JSON.stringify(
              {
                url: page.url(),
                count: visible.length,
                hidden: matches.length - visible.length,
                matches: visible,
              },
              null,
              2,
            ),
          );
          if (!visible.length) process.exitCode = 1;
        }),
      );
    }),
);

const explore = command(
  "explore",
  "Visit pages once and inventory every clickable element into an index with @eNN handles",
  {
    target: Argument.String("target").pipe(
      Argument.withDescription("a scenario file, or a URL/path to inventory"),
    ),
    // A flag takes one value, so in `--path /a /b` the /b arrives here, as one of the paths.
    paths: Argument.String("paths").pipe(
      Argument.withDescription("more paths to visit, as with --path"),
      Argument.variadic(),
    ),
    ...shared,
    out: value("out", "dir", "output directory", "o"),
    base: value("base", "url", "base URL prepended to relative paths"),
    path: Flag.String("path").pipe(
      Flag.withMetavar("path"),
      Flag.withDescription("extra paths to visit: --path /a /b, or --path /a --path /b"),
      Flag.atLeast(0),
    ),
    waitFor: value(
      "wait-for",
      "selector",
      "wait for this selector on each page before inventorying",
    ),
    settle: numeric("settle", "ms", "extra settle time per page", Milliseconds).pipe(Flag.optional),
    noHtml: off("no-html", "skip the HTML inventory page"),
    noSession: off("no-session", "ignore a running screenplay session and launch a fresh browser"),
    list: on("list", "print the inventory to stdout as text instead of writing files"),
  },
  (o) =>
    Effect.gen(function* () {
      const target = o.target;
      const extra = [...o.path, ...o.paths];
      const isScenario = /\.(ts|mts|cts|tsx|js|mjs|cjs)$/.test(target);
      const overrides = yield* parseOverrides(o);
      let pages: { path: string; waitFor?: string; settle?: number }[];
      let baseUrl = o.base;
      let setup: ((page: Page) => Promise<void>) | undefined;

      if (isScenario) {
        const { importScenario } = yield* Effect.promise(() => import("./load-scenario.js"));
        const scenario = yield* importScenario(target);
        const plan = scenario.explore;
        if (!plan)
          return yield* new ScenarioLoadError({
            file: target,
            message: `${target} does not export an \`explore\` plan. Add one, or pass a URL to inventory directly.`,
          });
        pages = plan.pages;
        baseUrl = baseUrl ?? plan.baseUrl;
        setup = plan.setup;
        overrides.name = undefined;
        for (const p of extra) pages.push({ path: p, waitFor: o.waitFor, settle: o.settle });
      } else {
        // `auto` inventories wherever the session is: an app's window, or the page it is on.
        if (!baseUrl && target !== "auto")
          return yield* new UsageError({
            message:
              "Pass --base <url> when inventorying a URL directly, or use a scenario file. `screenplay explore auto` inventories the session's page, or an app session's window, as it is.",
          });
        pages = [{ path: target, waitFor: o.waitFor, settle: o.settle }];
        for (const p of extra) pages.push({ path: p, waitFor: o.waitFor, settle: o.settle });
      }

      const outDir =
        o.out ??
        join(
          "recordings",
          `explore-${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}`,
        );
      const { explore: inventory } = yield* Effect.promise(() => import("./runner/explore.js"));
      const res = yield* inventory({
        pages,
        outDir,
        baseUrl,
        setup,
        config: overrides,
        log,
        html: !o.noHtml,
        noSession: o.noSession,
      });

      if (o.list) {
        for (const page of res.bundle.pages) {
          console.log(`\n${page.url}`);
          for (const el of page.elements) {
            console.log(
              `  ${el.handle.padEnd(6)} ${el.role.padEnd(9)} ${JSON.stringify(el.name).slice(0, 70)}${el.disabled ? " (disabled)" : ""}`,
            );
          }
        }
      }
      console.log(
        JSON.stringify(
          {
            outDir: res.outDir,
            index: res.indexPath,
            pages: res.bundle.pages.map((p) => ({
              url: p.url,
              elements: p.elements.length,
              ambiguous: p.ambiguous.length,
            })),
            total: res.bundle.pages.reduce((n, p) => n + p.elements.length, 0),
            pagesSheet: res.sheets[0],
            html: res.html,
          },
          null,
          2,
        ),
      );
    }),
);

const sanitizeCommand = command(
  "sanitize-take",
  "Permanently cover redacted pixels and remove sensitive layout names in a take",
  {
    dir: Argument.String("recordingDir"),
  },
  ({ dir }) =>
    Effect.gen(function* () {
      console.log(JSON.stringify(yield* sanitizeDirectory(dir), null, 2));
    }),
);

const render = command(
  "render",
  "Render (or re-render) a captured recording with the given look. The recording keeps that look for later renders",
  {
    recordingDir: Argument.String("recordingDir").pipe(
      Argument.withDescription("directory containing manifest.json"),
    ),
    ...shared,
    format: renderFormatFlag,
    encoder: encoderFlag,
    autoZoom: autoZoomFlag,
    codec: codecFlag,
    brand: brandFlag,
    plugin: pluginFlag,
    out: Flag.String("out").pipe(
      Flag.withMetavar("file"),
      Flag.withDescription(
        "output file; .mp4, .webm, .gif, .webp, .html, .mdx or .md picks the format, and .vtt or .srt writes the captions as subtitles. Repeatable: each -o is one more file from the same render",
      ),
      Flag.withAlias("o"),
      Flag.atLeast(0),
    ),
    preset: presetFlag("write a file"),
    noContactSheet: off("no-contact-sheet", "skip the keyframe sheet"),
    sanitizeTake: sanitizeFlag,
    resetLook: on(
      "reset-look",
      "drop the look saved by earlier renders and start again from the recorded config",
    ),
    draft: on(
      "draft",
      "render a quick draft to check a look: <recordingDir>/draft.mp4 (or one -o or --preset), half size, at most 30 fps, no motion blur. It never saves the look",
    ),
    voiceover: on(
      "voiceover",
      "speak the captions and s.say() lines with macOS say, or the look's voiceover.command, on this machine. Saved with the look; -c '{\"voiceover\":false}' turns it off",
    ),
    voice: value(
      "voice",
      "name",
      "the voiceover's voice (a name `say -v '?'` lists); turns the voiceover on",
    ),
    locale: value(
      "locale",
      "tag",
      "render with a specific BCP 47 locale (applies i18n.catalog, fonts, voiceover, and BiDi subtitles without re-recording)",
    ),
    locales: value(
      "locales",
      "all|list",
      "fan out localized renders for `all` configured i18n.locales or a comma-separated list (e.g. `en,de,ja,ar`)",
    ),
  },
  (o) =>
    Effect.gen(function* () {
      const { render: renderTake } = yield* Effect.promise(() => import("./compositor/render.js"));
      const rawConfig = yield* parseOverrides(o);
      let config: UserScenarioConfig = rawConfig;
      if (o.brand !== undefined) {
        const brandMod = yield* Effect.promise(() => import("./brand/brand-config.js"));
        const foundFile =
          brandMod.discoverBrandConfig(resolve(o.recordingDir)) ??
          brandMod.discoverBrandConfig(process.cwd());
        const brand = foundFile
          ? yield* brandMod.resolveBrandKit(
              yield* brandMod.loadBrandWorkspace(foundFile),
              o.brand,
              foundFile,
            )
          : yield* brandMod.loadBrandFor(resolve(o.recordingDir), o.brand);
        if (brand) {
          const scheme =
            rawConfig.browser?.colorScheme ??
            (typeof rawConfig.frame?.window === "object" && rawConfig.frame.window.dark === false
              ? "light"
              : "dark");
          const brandPatch = brandMod.brandKitToConfig(brand, scheme);
          config = {
            ...brandPatch,
            ...rawConfig,
            frame: { ...brandPatch.frame, ...rawConfig.frame },
            theme: { ...brandPatch.theme, ...rawConfig.theme },
          };
        }
      }
      const BUILTIN_FORMATS = new Set([
        "mp4",
        "mov",
        "webm",
        "gif",
        "webp",
        "tour",
        "mdx",
        "md",
        "player",
      ]);
      const extraFormat = o.format && !BUILTIN_FORMATS.has(o.format) ? o.format : undefined;
      if (o.format && !extraFormat) {
        config.output = {
          ...config.output,
          format: o.format as NonNullable<UserScenarioConfig["output"]>["format"],
        };
      }
      if (o.sanitizeTake && (o.draft || config.redact === false))
        return yield* new UsageError({
          message: "Sanitizing requires a saved look with redaction enabled.",
        });
      if (o.voiceover || o.voice)
        config.voiceover = {
          ...(typeof config.voiceover === "object" ? config.voiceover : {}),
          ...(o.voice ? { voice: o.voice } : {}),
        };
      if (o.locales) {
        if (o.locale)
          return yield* new UsageError({
            message: "Pass either --locale or --locales, not both.",
          });
        const { renderLocalesEffect } = yield* Effect.promise(() => import("./i18n/matrix.js"));
        const matrix = yield* renderLocalesEffect({
          recordingDir: o.recordingDir,
          outFile: o.out[0],
          locales: o.locales,
          config,
          resetLook: o.resetLook || undefined,
          draft: o.draft || undefined,
          contactSheet: !o.noContactSheet,
          log,
          onProgress: progress,
        });
        console.log(
          JSON.stringify(
            {
              locales: matrix.locales.map((entry) => ({
                locale: entry.locale,
                dir: entry.dir,
                voiceoverDir: entry.voiceoverDir,
                ...renderedJson(entry.result),
              })),
              ...warn(matrix.warnings),
            },
            null,
            2,
          ),
        );
        return;
      }
      const outputs = [
        ...o.out.map((file) => ({ file })),
        ...(yield* parsePresets(o.preset, o.plugin)),
      ];
      const res = yield* renderTake({
        recordingDir: o.recordingDir,
        outputs: outputs.length ? outputs : undefined,
        config,
        resetLook: o.resetLook || undefined,
        draft: o.draft || undefined,
        contactSheet: !o.noContactSheet,
        locale: o.locale,
        noSaveLook: o.locale ? true : undefined,
        plugins: o.plugin.length ? o.plugin : undefined,
        extraFormat,
        log,
        onProgress: progress,
      });
      if (o.sanitizeTake) yield* sanitizeDirectory(o.recordingDir);
      console.log(JSON.stringify({ ...renderedJson(res), ...warn(res.warnings) }, null, 2));
    }),
);

const renderBatchCommand = command(
  "render-batch",
  "Validate rows against a data-bound template, deduplicate shared captures, and render variants in parallel",
  {
    templateFile: Argument.String("template").pipe(
      Argument.withDescription("template .ts/.js/.mjs file exporting defineTemplate(...)"),
    ),
    data: value(
      "data",
      "file",
      "row data file (.jsonl, .json array, or .csv) validated before capture/render",
    ),
    outDir: value("out-dir", "dir", "output directory (default: batch-out)"),
    concurrency: numeric("concurrency", "n", "max concurrent row renders (default: 4)", Count).pipe(
      Flag.optional,
    ),
    take: value(
      "take",
      "dir",
      "reuse an existing recording directory for all rows instead of capturing",
    ),
    plugin: pluginFlag,
    dryRun: on("dry-run", "validate rows, compute capture groups and cache keys, skip rendering"),
    noCache: on("no-cache", "ignore and skip writing .batch-cache"),
    noContactSheet: off("no-contact-sheet", "skip keyframe contact sheets"),
  },
  (o) =>
    Effect.gen(function* () {
      if (!o.data) {
        return yield* new UsageError({
          message: "render-batch requires --data <rows.jsonl|rows.json|rows.csv>.",
        });
      }
      const { importTemplate, parseRowsFile, renderBatchEffect } = yield* Effect.promise(
        () => import("./templates/batch.js"),
      );
      const template = yield* importTemplate(o.templateFile);
      const rows = yield* parseRowsFile(o.data);
      const manifest = yield* renderBatchEffect({
        template,
        rows,
        outDir: o.outDir ?? "batch-out",
        takeDir: o.take,
        concurrency: o.concurrency,
        plugins: o.plugin.length ? o.plugin : undefined,
        dryRun: o.dryRun || undefined,
        noCache: o.noCache || undefined,
        contactSheet: !o.noContactSheet,
        log,
      });
      console.log(JSON.stringify(manifest, null, 2));
      if (manifest.failed > 0) process.exitCode = 1;
    }),
);

const lintCommand = command(
  "lint",
  "Check WCAG contrast, brand palette/font allowlists, logo/PiP collisions, and social safe zones",
  {
    target: Argument.String("takeOrScenario").pipe(
      Argument.withDescription("recording directory (manifest.json) or scenario .ts/.js file"),
    ),
    brand: brandFlag,
    strictBrand: on(
      "strict-brand",
      "exit non-zero when any brand, contrast, collision, or safe-zone error is found",
    ),
    config: shared.config,
  },
  (o) =>
    Effect.gen(function* () {
      const targetPath = resolve(o.target);
      if (!existsSync(targetPath)) {
        return yield* new UsageError({ message: `Path not found: ${targetPath}` });
      }
      const brandMod = yield* Effect.promise(() => import("./brand/brand-config.js"));
      const { lintBrand } = yield* Effect.promise(() => import("./brand/brand-lint.js"));
      const { logoDimensions } = yield* Effect.promise(() => import("./compositor/render.js"));
      const { decodeManifest } = yield* Effect.promise(() => import("./schema/manifest.js"));
      const { resolveLogo } = yield* Effect.promise(() => import("./config.js"));

      const isDir = statSync(targetPath).isDirectory();
      const rawOverrides = yield* parseOverrides({ config: o.config });
      let baseCfg: UserScenarioConfig;
      let startDir = isDir ? targetPath : dirname(targetPath);
      if (isDir) {
        const manifestFile = join(targetPath, "manifest.json");
        if (!existsSync(manifestFile)) {
          return yield* new UsageError({ message: `No manifest.json in ${targetPath}` });
        }
        const parsedManifest = yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown))(
          readFileSync(manifestFile, "utf8"),
        ).pipe(
          Effect.mapError(
            (cause) =>
              new ConfigError({
                message: `Could not parse ${manifestFile} as JSON: ${messageOf(cause)}.`,
              }),
          ),
        );
        const manifest = yield* decodeManifest(parsedManifest, manifestFile);
        baseCfg = resolveConfig(manifest.config, manifest.renderConfig, rawOverrides);
      } else {
        const { importScenario } = yield* Effect.promise(() => import("./load-scenario.js"));
        const scenario = yield* importScenario(targetPath);
        baseCfg = resolveConfig(scenario.config, rawOverrides);
      }
      const requestedBrand = o.brand ?? baseCfg.brand;
      const brand = yield* brandMod.loadBrandFor(startDir, requestedBrand);
      const scheme = baseCfg.browser?.colorScheme ?? "dark";
      const cfg = brand
        ? resolveConfig(brandMod.brandKitToConfig(brand, scheme), baseCfg)
        : resolveConfig(baseCfg);
      const logoCfg = resolveLogo(cfg.frame.logo);
      let logoSize: { width: number; height: number } | undefined;
      if (logoCfg) {
        const logoFile = existsSync(logoCfg.path) ? logoCfg.path : join(startDir, logoCfg.path);
        if (existsSync(logoFile)) logoSize = logoDimensions(readFileSync(logoFile));
      }
      const report = yield* lintBrand({
        cfg,
        brand,
        strict: o.strictBrand,
        logoSize,
      });
      console.log(JSON.stringify(report, null, 2));
      if (o.strictBrand && !report.ok) process.exitCode = 1;
    }),
);

const compareCommand = command(
  "compare",
  "Compare two recording directories in one silent video and a keyframe sheet",
  {
    takeA: Argument.String("takeA"),
    takeB: Argument.String("takeB"),
    mode: Flag.Literals("mode", ["split", "wipe", "stack"]).pipe(
      Flag.withDescription("side by side (default), animated wipe, or top and bottom"),
      Flag.optional,
    ),
    sync: Flag.String("sync").pipe(
      Flag.withMetavar("start|stretch|step:<name>"),
      Flag.withDescription(
        "align starts (default), match durations, or align the first named step or mark",
      ),
      Flag.filterMap(
        Schema.decodeUnknownOption(
          Schema.Union([
            Schema.Literals(["start", "stretch"]),
            Schema.TemplateLiteral(["step:", Schema.String]),
          ]),
        ),
        () => "start, stretch or step:<name>",
      ),
      Flag.optional,
    ),
    labels: Flag.String("labels").pipe(
      Flag.withMetavar("A,B"),
      Flag.withDescription('two labels (default "Before,After")'),
      Flag.filterMap(
        (s) =>
          Schema.decodeUnknownOption(Schema.Tuple([Schema.NonEmptyString, Schema.NonEmptyString]))(
            s.split(",").map((label) => label.trim()),
          ),
        () => "two comma-separated labels",
      ),
      Flag.optional,
    ),
    timers: on("timers", "show elapsed seconds for each take"),
    background: value(
      "background",
      "css",
      "background preset, CSS colour or gradient (default midnight)",
    ),
    width: shared.width,
    height: shared.height,
    fps: numeric("fps", "n", "frame rate (default 30 for video, 20 for images)", Positive).pipe(
      Flag.optional,
    ),
    outFile: value("out", "file", "destination (default compare.<format>)", "o"),
    format: Flag.Literals("format", ["mp4", "webm", "gif", "webp"]).pipe(
      Flag.withDescription("output format (default from --out, otherwise mp4)"),
      Flag.optional,
    ),
    maxBytes: Flag.String("max-bytes").pipe(
      Flag.withDescription("size limit in bytes or with a unit such as 10MB"),
      Flag.filterMap(
        (s) => Schema.decodeOption(ByteSize)(/^\d+$/.test(s) ? Number(s) : s),
        () => "bytes or a size such as 10MB",
      ),
      Flag.optional,
    ),
    json: on("json", "print paths, timing and file details as JSON"),
  },
  ({ json, ...options }) =>
    Effect.gen(function* () {
      const { compare } = yield* Effect.promise(() => import("./compositor/compare.js"));
      const { outFile: video, contactSheet: keyframes, ...details } = yield* compare(options);
      if (json) console.log(JSON.stringify({ video, keyframes, ...details }, null, 2));
      else {
        for (const warning of details.warnings) log(warning);
        console.log(`Wrote ${video} and ${keyframes}`);
      }
    }),
);

const exportTourCommand = command(
  "export-tour",
  "Export a recorded take as a self-contained interactive HTML tour (standalone .html or sidecar folder)",
  {
    recordingDir: Argument.String("recordingDir").pipe(
      Argument.withDescription("directory containing manifest.json"),
    ),
    out: value(
      "out",
      "path",
      "output .html file or folder (default <recordingDir>/tour.html, or tour/ with --sidecar)",
      "o",
    ),
    sidecar: on(
      "sidecar",
      "emit sidecar folder (index.html, tour.json, images/, audio/) instead of single inlined HTML",
    ),
    writeManifest: on(
      "write-manifest",
      "also emit a sibling .json manifest alongside a standalone .html file",
    ),
    title: value("title", "text", "override tour title"),
    encoding: Flag.Literals("encoding", ["webp", "jpeg", "png"]).pipe(
      Flag.withMetavar("webp|jpeg|png"),
      Flag.withDescription("image format for step frames (default: webp)"),
      Flag.optional,
    ),
    noAudio: off("no-audio", "omit cached voiceover audio clips"),
    ctaLabel: value("cta-label", "text", "CTA button label shown on the final step"),
    ctaUrl: value("cta-url", "url", "CTA button URL shown on the final step"),
    resetLook: on("reset-look", "ignore saved renderConfig overrides"),
    config: shared.config,
  },
  (o) =>
    Effect.gen(function* () {
      if ((o.ctaLabel && !o.ctaUrl) || (!o.ctaLabel && o.ctaUrl)) {
        return yield* new UsageError({
          message: "Pass both --cta-label and --cta-url together to add a CTA button.",
        });
      }
      const { exportTour } = yield* Effect.promise(() => import("./exporters/tour.js"));
      const res = yield* exportTour({
        recordingDir: o.recordingDir,
        outPath: o.out,
        sidecar: o.sidecar || undefined,
        writeManifest: o.writeManifest || undefined,
        title: o.title,
        encoding: o.encoding,
        audio: !o.noAudio,
        cta: o.ctaLabel && o.ctaUrl ? { label: o.ctaLabel, url: o.ctaUrl } : undefined,
        config: o.config ? yield* parseConfigFlag(o.config) : undefined,
        resetLook: o.resetLook || undefined,
        log,
      });
      console.log(
        JSON.stringify(
          {
            html: res.htmlFile,
            manifest: res.manifestFile,
            imagesDir: res.imagesDir,
            audioDir: res.audioDir,
            steps: res.steps,
            chapters: res.chapters,
            bytes: res.bytes,
            standalone: res.standalone,
          },
          null,
          2,
        ),
      );
    }),
);

const previewSheetCommand = command(
  "preview-sheet",
  "Draw selected moments as a labelled JPEG without encoding a video or saving the look",
  {
    recordingDir: Argument.String("recordingDir"),
    config: shared.config,
    out: value("out", "file", "JPEG path (default <recordingDir>/preview-sheet.jpg)", "o"),
    count: numeric("count", "n", "number of frames (default 9, maximum 16)", Count).pipe(
      Flag.optional,
    ),
    at: value("at", "seconds", "comma-separated video timestamps"),
    width: shared.width,
    columns: numeric("columns", "n", "tiles per row", Count).pipe(Flag.optional),
    grid: on("grid", "show a rule-of-thirds grid"),
  },
  (o) =>
    Effect.gen(function* () {
      const { previewSheet } = yield* Effect.promise(() => import("./compositor/preview-sheet.js"));
      const result = yield* previewSheet({
        recordingDir: o.recordingDir,
        outFile: o.out,
        config: o.config ? yield* parseConfigFlag(o.config) : undefined,
        timestamps: o.at?.split(",").map((t) => (t.trim() ? Number(t) : NaN)),
        count: o.count,
        width: o.width,
        columns: o.columns,
        grid: o.grid,
      });
      console.log(JSON.stringify(result, null, 2));
    }),
);

const frame = command(
  "frame",
  "Write one moment of a captured recording as the page was captured, with a grid in CSS pixels, the camera's view, the spotlight and the cursor, and list the named elements on screen then: what an edit names",
  {
    recordingDir: Argument.String("recordingDir").pipe(
      Argument.withDescription("directory containing manifest.json"),
    ),
    at: numeric(
      "at",
      "seconds",
      "seconds into the video, as render's zooms list times them",
      Moment,
    ),
    out: value("out", "file", "the PNG to write. Default <recordingDir>/frame-<at>s.png", "o"),
    chapter: value(
      "chapter",
      "name|n",
      "in a take recorded in chapters, the chapter --at counts from",
    ),
  },
  (o) =>
    Effect.gen(function* () {
      const { frameAt } = yield* Effect.promise(() => import("./compositor/frame.js"));
      const res = yield* frameAt({
        recordingDir: o.recordingDir,
        at: o.at,
        out: o.out,
        chapter: o.chapter,
      });
      console.log(JSON.stringify(res, null, 2));
    }),
);

const dryRun = command(
  "dry-run",
  "Run a scenario at recording pace without capturing or rendering, screenshotting every step into one contact sheet",
  {
    scenario: Argument.String("scenario").pipe(Argument.withDescription("scenario .ts/.js file")),
    ...shared,
    out: value("out", "dir", "output directory", "o"),
    scale: numeric("scale", "n", "screenshot scale factor, e.g. 0.5", Positive).pipe(Flag.optional),
    columns: numeric("columns", "n", "contact sheet columns", Count).pipe(Flag.optional),
    fast: on(
      "fast",
      "skip pacing: instant typing, no waits. Quicker, but not the run the recording will be",
    ),
    noContactSheet: off("no-contact-sheet", "keep individual screenshots only"),
    noSession: off("no-session", "launch a fresh browser instead of a tab of the running session"),
  },
  (o) =>
    Effect.gen(function* () {
      const [{ importScenario }, runner] = yield* Effect.promise(() =>
        Promise.all([import("./load-scenario.js"), import("./runner/index.js")]),
      );
      const file = o.scenario;
      const scenario = yield* importScenario(file);
      const overrides = yield* parseOverrides(o);
      overrides.dryRun = { ...overrides.dryRun };
      if (o.scale) overrides.dryRun.scale = o.scale;
      if (o.columns) overrides.dryRun.columns = o.columns;
      if (o.noContactSheet) overrides.dryRun.contactSheet = false;
      const outDir = o.out ?? runner.defaultOutDir(file, scenario.config.name);
      const res = yield* runner.dryRun(scenario, {
        outDir,
        config: overrides,
        log,
        fast: o.fast || undefined,
        session: !o.noSession,
      });
      console.log(
        JSON.stringify(
          {
            outDir: res.outDir,
            contactSheet: res.contactSheet,
            steps: res.steps.length,
            error: res.error,
            ...warn(res.warnings),
          },
          null,
          2,
        ),
      );
      if (res.error) process.exitCode = 1;
    }),
);

/**
 * Wait until the login is over: Enter on stdin, a page URL matching `url`, the last window
 * closing, or `timeoutSec` passing. A closed window is caught when its last page closes, while
 * the context is still alive. Once it is over, stdin and the timer are let go, so nothing keeps
 * the process waiting.
 */
const loginEnded = (context: BrowserContext, url?: RegExp, timeoutSec?: number) =>
  Effect.callback<{ how: "enter" | "url" | "closed" | "timeout"; page?: Page }>((resume) => {
    const enter = () => end({ how: "enter" });
    const timer = timeoutSec
      ? setTimeout(() => end({ how: "timeout" }), timeoutSec * 1000)
      : undefined;
    const watch = (page: Page) => {
      page.on("close", () => {
        if (!context.pages().length) end({ how: "closed" });
      });
      if (!url) return;
      page.on("framenavigated", (f) => {
        if (f === page.mainFrame() && url.test(f.url())) end({ how: "url", page });
      });
      if (url.test(page.url())) end({ how: "url", page });
    };
    const release = () => {
      process.stdin.off("data", enter);
      process.stdin.pause();
      clearTimeout(timer);
      context.off("page", watch);
    };
    let over = false;
    function end(how: { how: "enter" | "url" | "closed" | "timeout"; page?: Page }) {
      if (over) return;
      over = true;
      release();
      resume(Effect.succeed(how));
    }
    process.stdin.once("data", enter);
    context.pages().forEach(watch);
    context.on("page", watch);
    return Effect.sync(release);
  });

const login = command(
  "login",
  "Open a visible browser so you can log in, then save cookies/localStorage/IndexedDB to a state file",
  {
    url: Flag.String("url").pipe(Flag.withMetavar("url"), Flag.withDescription("page to open")),
    out: valueOr("out", "file", "state file", "state.json", "o"),
    waitForUrl: value(
      "wait-for-url",
      "regex",
      "save as soon as a page URL matches this regular expression, e.g. /dashboard. Needs no terminal",
    ),
    timeout: numeric(
      "timeout",
      "seconds",
      "give up with an error if the login has not finished by then (default: no limit)",
      Seconds,
    ).pipe(Flag.optional),
    chromium: value("chromium", "path", "Chromium/Chrome executable to use"),
    profile: value("profile", "dir", "persistent Chromium user data dir to reuse"),
  },
  (o) =>
    Effect.gen(function* () {
      const { acquireBrowser, tryBrowser } = yield* Effect.promise(() => import("./browser.js"));
      const url = o.waitForUrl ? new RegExp(o.waitForUrl) : undefined;
      const out = resolve(o.out);
      const cfg = resolveConfig({
        browser: { headless: false, executablePath: o.chromium, userDataDir: o.profile },
      });
      // The exit code when nothing was saved, after saying why. The browser closes after the message, as the scope ends.
      const failed = yield* Effect.scoped(
        Effect.gen(function* () {
          const { context } = yield* acquireBrowser(
            cfg.browser,
            { width: 1280, height: 800, deviceScaleFactor: 1 },
            log,
          );
          const fail = (msg: string, code = 1) => Effect.sync(() => (log(msg), code));
          // A normal context outlives its windows. A --profile browser does not: once its last window
          // closes, Chromium unloads the profile (and quits on Linux and Windows), so its state can't be read.
          const closeSaves = !o.profile;
          const page = context.pages()[0] ?? (yield* tryBrowser(() => context.newPage()));
          yield* tryBrowser(() => page.goto(o.url));
          if (url)
            log(
              `Log in in the browser window. The state is saved once a page URL matches "${o.waitForUrl}"...`,
            );
          else if (process.stdin.isTTY)
            log(
              `Log in in the browser window, then press Enter here${closeSaves ? " or close the window" : ""} to save the state...`,
            );
          else if (closeSaves)
            log(
              "Log in in the browser window, then close the window to save the state. (stdin is not a terminal, so Enter can't save it. To save without closing the window, run with --wait-for-url <regex>, a URL the app shows once you are logged in.)",
            );
          else
            log(
              "stdin is not a terminal, so Enter can't save the state, and with --profile closing the window can't either. Run with --wait-for-url <regex>, a URL the app shows once you are logged in.",
            );
          const ended = yield* loginEnded(context, url, o.timeout);
          if (ended.how === "timeout") {
            return yield* fail(
              `screenplay login gave up after ${o.timeout}s: ${url ? `no page reached a URL matching "${o.waitForUrl}"` : "the login was not finished"}. Nothing was saved.`,
              124,
            );
          }
          if (ended.how === "closed" && url)
            return yield* fail(
              `The browser window was closed before any page reached a URL matching "${o.waitForUrl}". Nothing was saved.`,
            );
          // The page the login landed on may still be storing its tokens. One that never goes idle has had 10s.
          const landed = ended.page;
          if (landed)
            yield* tryBrowser(() =>
              landed.waitForLoadState("networkidle", { timeout: 10000 }),
            ).pipe(Effect.catchIf(timedOut, () => Effect.void));
          if (!closeSaves && !context.pages().length) {
            return yield* fail(
              "The browser window was closed before the state was saved, and a --profile browser can't be read after that. Nothing was saved. Keep the window open, and press Enter or pass --wait-for-url.",
            );
          }
          const state = yield* tryBrowser(() => context.storageState({ indexedDB: true })).pipe(
            // storageState has no timeout of its own, and a browser that is going away may never
            // answer it. Either way nothing can be saved, which the next line reports.
            Effect.timeoutOrElse({ duration: 30000, orElse: () => Effect.undefined }),
            Effect.catchTag("BrowserError", () => Effect.undefined),
          );
          if (!state)
            return yield* fail(
              "The browser closed or stopped responding before its state could be read. Nothing was saved.",
            );
          mkdirSync(dirname(out), { recursive: true });
          writeFileSync(out, JSON.stringify(state, null, 2));
          return 0;
        }),
      );
      if (failed) process.exitCode = failed;
      else console.log(JSON.stringify({ state: out }));
    }),
);

/** Videos render on Skia alone: without it nothing renders, so both checks say so plainly. */
const SKIA_MISSING =
  "videos cannot be rendered on this machine. Reinstall screenplay so @napi-rs/canvas fetches its binary for this platform";

const doctor = command(
  "doctor",
  "Check Chromium, ffmpeg, the renderer, the GPU renderer, native helper & permissions, and with --app an Electron or native desktop app",
  {
    chromium: value("chromium", "path", "Chromium/Chrome executable to use"),
    app: value(
      "app",
      "app",
      "also check a desktop app: Electron fuse/version (for Electron apps) or running window & accessibility coverage (for native apps)",
    ),
  },
  (o) =>
    Effect.gen(function* () {
      const [{ chromiumInfo }, { nativeRendererError }, nativeMod, { describeGpu }] =
        yield* Effect.promise(() =>
          Promise.all([
            import("./browser.js"),
            import("./compositor/render.js"),
            import("./native/driver.js"),
            import("./gpu-binary.js"),
          ]),
        );
      const cfg = resolveConfig({ browser: { executablePath: o.chromium } });
      const chromium = yield* Effect.try({
        try: () => chromiumInfo(cfg.browser),
        catch: (cause) => new BrowserError({ message: messageOf(cause), cause }),
      }).pipe(
        // Reported in the JSON, which is what doctor is for.
        Effect.catchTag("BrowserError", (e) => Effect.succeed({ error: e.message })),
      );
      const nativeErr = yield* Effect.promise(nativeRendererError);
      const renderer = nativeErr
        ? { error: `Skia canvas did not load (${nativeErr.split("\n")[0]}); ${SKIA_MISSING}` }
        : "skia";
      const ffmpeg = yield* ffmpegLine;
      const oldNode = yield* nodeTooOld;
      // Asked of Chromium, by drawing a frame, rather than told by platform: it is Chromium that decides.
      const { deterministicProbe } = yield* Effect.promise(() => import("./runner/capture.js"));
      const unsupported = yield* deterministicProbe(cfg.browser);
      const deterministicCapture = unsupported ? { error: unsupported } : "works";
      const appArg = o.app;
      const appCfg = appArg ? nativeMod.appConfigFromArg(appArg) : undefined;
      const wantsNativeApp = appCfg ? nativeMod.isNativeAppConfig(appCfg) : false;
      const native = yield* Effect.scoped(
        nativeMod.describeNativeHelper(wantsNativeApp ? appCfg : undefined),
      );
      const mobile = yield* Effect.flatMap(
        Effect.promise(() => import("./mobile/driver.js")),
        ({ describeMobileTools }) => describeMobileTools(),
      );
      const app =
        appCfg && !wantsNativeApp && typeof appCfg.path === "string"
          ? yield* Effect.flatMap(
              Effect.promise(() => import("./electron/launch.js")),
              ({ describeApp }) => describeApp(appCfg.path as string),
            )
          : wantsNativeApp
            ? native.app
            : undefined;
      console.log(
        JSON.stringify(
          {
            ...(app ? { app } : {}),
            native,
            mobile,
            chromium,
            ffmpeg: ffmpeg ?? "missing",
            renderer,
            gpu: describeGpu(),
            deterministicCapture,
            node: oldNode ? { error: oldNode } : process.version,
            platform: process.platform,
          },
          null,
          2,
        ),
      );
    }),
);

/** The first line of `ffmpeg -version`, or undefined: `doctor` and `setup` report a missing ffmpeg and one that does not run alike, as missing. */
const ffmpegLine = Effect.flatMap(
  Effect.promise(() => import("./ffmpeg.js")),
  ({ ffmpegVersionLine }) =>
    ffmpegVersionLine.pipe(Effect.catchTag("FfmpegError", () => Effect.undefined)),
);

/** What `doctor` and `setup` say when this Node is older than package.json's `engines` allows, or undefined. */
const nodeTooOld = Effect.map(
  Effect.promise(() => Promise.all([import("effect/SemVer"), import("effect/SemVerRange")])),
  ([SemVer, SemVerRange]) =>
    SemVerRange.matches(
      SemVerRange.parseUnsafe(pkg.engines.node),
      SemVer.parseUnsafe(process.versions.node),
    )
      ? undefined
      : `${process.version} is too old; screenplay needs Node ${pkg.engines.node}`,
);

const setup = command(
  "setup",
  "Get this machine ready to record: download Chromium, check ffmpeg, and prove a headless browser starts. With --app, check an Electron app instead of Chromium. Safe to run again",
  {
    app: value(
      "app",
      "path",
      "record this Electron app: check it, its Electron version and fuse, and download no Chromium",
    ),
    withDeps: on(
      "with-deps",
      "also install the system libraries Chromium needs on Linux (uses sudo when not root)",
    ),
    chromium: value("chromium", "path", "use this Chromium/Chrome instead of downloading one"),
  },
  (o) =>
    Effect.gen(function* () {
      const steps: { step: string; ok: boolean; detail: string }[] = [];
      const say = (step: string, ok: boolean, detail: string) => {
        steps.push({ step, ok, detail });
        console.log(`${ok ? "✓" : "✗"} ${step}: ${detail}`);
      };
      const oldNode = yield* nodeTooOld;
      say("node", !oldNode, oldNode ?? process.version);

      const cfg = resolveConfig({ browser: { executablePath: o.chromium } });
      const browser = yield* Effect.promise(() => import("./browser.js"));
      const appArg = o.app;
      if (appArg) {
        // Desktop apps need no Playwright Chromium download: Electron uses its own, and native
        // desktop apps use screenplay-native + OS capture.
        const nativeMod = yield* Effect.promise(() => import("./native/driver.js"));
        const appCfg = nativeMod.appConfigFromArg(appArg);
        if (nativeMod.isNativeAppConfig(appCfg)) {
          const rep = yield* Effect.scoped(nativeMod.describeNativeHelper(appCfg));
          say(
            "native helper",
            rep.available,
            rep.available
              ? `${rep.binary} (${rep.os}/${rep.arch} v${rep.version})`
              : (rep.error ?? "unavailable"),
          );
          if (rep.available) {
            const permsOk = !rep.permissionWarning && !rep.screenLocked;
            const host = rep.permissionHost?.name ? ` (${rep.permissionHost.name})` : "";
            say(
              "permissions",
              permsOk,
              rep.screenLocked
                ? "screen is locked; unlock the machine to inspect or record native apps"
                : (rep.permissionWarning ?? `Accessibility and Screen Recording granted${host}`),
            );
            if (rep.app) {
              const appOk = !rep.app.error && !!rep.app.selectedWindow;
              say(
                "app",
                appOk,
                rep.app.error
                  ? rep.app.error
                  : `${rep.app.label}: window ${rep.app.selectedWindow!.windowId} (${rep.app.selectedWindow!.width}x${rep.app.selectedWindow!.height} @${rep.app.selectedWindow!.scale}x, ${rep.app.accessibilityNodes ?? 0} accessibility nodes)`,
              );
            }
          }
        } else {
          const { describeApp } = yield* Effect.promise(() => import("./electron/launch.js"));
          const app = yield* describeApp(resolve(appArg));
          const ok =
            !("error" in app) && app.inspectFuse !== "off" && app.inspectFuse !== "removed";
          say(
            "app",
            ok,
            "error" in app
              ? String(app.error)
              : `${String(app.name)} (Electron ${String(app.electron)}) at ${String(app.path)}; EnableNodeCliInspectArguments is ${String(app.inspectFuse)}, so it ${String(app.hidden)}`,
          );
        }
        const ff = yield* ffmpegLine;
        say(
          "ffmpeg",
          !!ff,
          ff ? ff.split(" Copyright")[0] : "missing; set FFMPEG_PATH to an ffmpeg binary",
        );
        const { nativeRendererError } = yield* Effect.promise(
          () => import("./compositor/render.js"),
        );
        const nativeErr = yield* Effect.promise(nativeRendererError);
        say(
          "native renderer",
          !nativeErr,
          nativeErr
            ? `unavailable (${nativeErr.split("\n")[0]}); ${SKIA_MISSING}`
            : "Skia canvas loads; videos render without a browser",
        );
        const ready = steps.every((st) => st.ok);
        console.log(
          ready
            ? `\nReady. Next: npx screenplay session start --app ${JSON.stringify(appArg)}`
            : "\nNot ready: fix the ✗ lines above and run setup again.",
        );
        if (!ready) process.exitCode = 1;
        return;
      }
      if (o.withDeps && process.platform === "linux") {
        const { spawnSync } = yield* Effect.promise(() => import("node:child_process"));
        const cli = browser.playwrightCli();
        const root = process.getuid?.() === 0;
        const res = spawnSync(
          root ? process.execPath : "sudo",
          root
            ? [cli, "install-deps", "chromium"]
            : [process.execPath, cli, "install-deps", "chromium"],
          { stdio: "inherit" },
        );
        say(
          "system libraries",
          res.status === 0,
          res.status === 0 ? "installed" : "install-deps failed; run it with sudo yourself",
        );
      }
      const chromium = yield* browser.installChromium(cfg.browser, log).pipe(
        Effect.andThen(
          Effect.try({
            try: () => browser.chromiumInfo(cfg.browser),
            catch: (cause) => new BrowserError({ message: messageOf(cause), cause }),
          }),
        ),
        Effect.result,
      );
      if (Result.isSuccess(chromium))
        say(
          "chromium",
          true,
          `${chromium.success.version ?? "installed"} at ${chromium.success.path}`,
        );
      else say("chromium", false, chromium.failure.message);
      const ff = yield* ffmpegLine;
      say(
        "ffmpeg",
        !!ff,
        ff ? ff.split(" Copyright")[0] : "missing; set FFMPEG_PATH to an ffmpeg binary",
      );
      const { nativeRendererError } = yield* Effect.promise(() => import("./compositor/render.js"));
      const nativeErr = yield* Effect.promise(nativeRendererError);
      say(
        "native renderer",
        !nativeErr,
        nativeErr
          ? `unavailable (${nativeErr.split("\n")[0]}); ${SKIA_MISSING}`
          : "Skia canvas loads; videos render without a browser",
      );

      // The real test: can a headless browser start and render a page here?
      const launched = yield* Effect.tryPromise({
        try: async () => {
          const { chromium } = await import("playwright");
          const launchedBrowser = await chromium.launch({
            headless: true,
            executablePath: browser.resolveExecutablePath(cfg.browser),
          });
          const page = await launchedBrowser.newPage();
          await page.setContent("<h1>screenplay</h1>");
          await launchedBrowser.close();
        },
        catch: (cause) => new BrowserError({ message: messageOf(cause), cause }),
      }).pipe(Effect.result);
      if (Result.isSuccess(launched))
        say("headless launch", true, "Chromium starts and renders a page");
      else {
        const msg = launched.failure.message.split("\n").slice(0, 3).join(" ");
        const missingLibs = /shared librar|error while loading|install-deps|dependencies/i.test(
          msg,
        );
        say(
          "headless launch",
          false,
          missingLibs && process.platform === "linux"
            ? `system libraries are missing. Run \`npx screenplay setup --with-deps\` (needs sudo). ${msg}`
            : msg,
        );
      }
      const ok = steps.every((s) => s.ok);
      console.log(
        ok
          ? "\nReady. Next: npx screenplay do goto <url>"
          : "\nNot ready: fix the ✗ lines above and run setup again.",
      );
      if (!ok) process.exitCode = 1;
    }),
);

const importTrace = command(
  "import-trace",
  "Compile a Playwright trace.zip archive into a screenplay defineScenario file",
  {
    trace: Argument.String("trace.zip").pipe(
      Argument.withDescription("Playwright trace archive (.zip)"),
    ),
    out: value("out", "file", "output scenario file (default: demo.ts)", "o"),
    name: value("name", "name", "scenario name inside defineScenario({ name })"),
    noCaptions: on("no-captions", "omit commented caption and callout slots"),
  },
  (o) =>
    Effect.gen(function* () {
      const { importTraceFile } = yield* Effect.promise(
        () => import("./playwright/trace-import.js"),
      );
      const outFile = o.out ?? "demo.ts";
      const result = importTraceFile(o.trace, outFile, {
        name: o.name,
        captionSlots: !o.noCaptions,
      });
      console.log(
        JSON.stringify(
          {
            file: resolve(outFile),
            name: result.scenarioName,
            actions: result.actions.length,
            droppedRetries: result.droppedRetries,
            startRecordingAtIndex: result.startRecordingAtIndex,
          },
          null,
          2,
        ),
      );
    }),
);

const importMaestro = command(
  "import-maestro",
  "Compile a Maestro .yaml mobile flow into a screenplay defineScenario file",
  {
    flow: Argument.String("flow.yaml").pipe(Argument.withDescription("Maestro YAML flow file")),
    out: value("out", "file", "output scenario file (default: mobile-demo.ts)", "o"),
    name: value("name", "name", "scenario name inside defineScenario({ name })"),
    platform: value("platform", "ios|android", "target mobile platform (default: ios)"),
    noCaptions: on("no-captions", "omit commented caption slots"),
  },
  (o) =>
    Effect.gen(function* () {
      const { importMaestroFile } = yield* Effect.promise(() => import("./mobile/maestro.js"));
      if (o.platform && o.platform !== "ios" && o.platform !== "android") {
        return yield* new UsageError({
          message: `--platform must be "ios" or "android", not "${o.platform}".`,
        });
      }
      const outFile = o.out ?? "mobile-demo.ts";
      const result = importMaestroFile(o.flow, outFile, {
        name: o.name,
        platform: o.platform as "ios" | "android" | undefined,
        captionSlots: !o.noCaptions,
      });
      console.log(
        JSON.stringify(
          {
            file: result.outFile,
            name: result.scenarioName,
            ...(result.appId ? { appId: result.appId } : {}),
            steps: result.steps,
            unsupportedCommands: result.unsupportedCommands,
          },
          null,
          2,
        ),
      );
    }),
);

const preview = command(
  "preview",
  "Open a take in the native GPU preview (macOS Apple Silicon) or cross-platform Web Studio (--web / auto-fallback)",
  {
    take: Argument.String("take-dir").pipe(
      Argument.withDescription("recording directory (a take)"),
      Argument.optional,
    ),
    web: on("web", "open the cross-platform HTML5 Web Preview Studio on 127.0.0.1"),
    port: numeric("port", "n", "port for Web Preview Studio (default: 0, ephemeral)", Port).pipe(
      Flag.optional,
    ),
    scenario: value("scenario", "file", "source scenario .ts file for Promote Edits & Re-record"),
    smoke: on("smoke", "passed on to screenplay-gpu preview"),
    bench: on("bench", "passed on to screenplay-gpu preview"),
  },
  (o) =>
    Effect.gen(function* () {
      const { resolveGpuBinary, runPreview, shouldUseWebPreview } = yield* Effect.promise(
        () => import("./gpu-binary.js"),
      );
      const found = resolveGpuBinary();
      if (shouldUseWebPreview(o, found)) {
        if (!o.take) {
          return yield* new UsageError({
            message:
              "screenplay preview --web needs a take directory: screenplay preview <take-dir> --web",
          });
        }
        const { startPreviewWebServer } = yield* Effect.promise(
          () => import("./preview-web/server.js"),
        );
        const reason = o.web ? "requested via --web" : "screenplay-gpu unavailable";
        const handle = yield* Effect.tryPromise({
          try: () =>
            startPreviewWebServer({
              takeDir: o.take!,
              port: o.port,
              scenarioFile: o.scenario,
            }),
          catch: (cause) =>
            new UsageError({ message: `Could not start Web Preview Studio: ${messageOf(cause)}` }),
        });
        console.log(`Screenplay Web Studio (${reason}): ${handle.url}`);
        console.error("Press Ctrl+C to stop.");
        return yield* Effect.acquireUseRelease(
          Effect.succeed(handle),
          () => Effect.never,
          (h) => Effect.promise(() => h.close()),
        );
      }
      process.exitCode = yield* runPreview(o, found);
    }),
);

const promoteEditsCommand = command(
  "promote-edits",
  "Merge saved renderConfig (frame, theme, captions, edits) from a take back into defineScenario({ ... }) in a .ts file",
  {
    takeDir: Argument.String("take-dir").pipe(
      Argument.withDescription("recording directory containing manifest.json or take.json"),
    ),
    scenarioFile: Argument.String("scenario-file").pipe(
      Argument.withDescription("source scenario .ts file containing defineScenario({ ... })"),
    ),
    apply: on("apply", "write the merged edits to the scenario file atomically"),
  },
  (o) =>
    Effect.gen(function* () {
      const { promoteEdits } = yield* Effect.promise(() => import("./authoring/promote-edits.js"));
      const res = yield* promoteEdits({
        takeDir: o.takeDir,
        scenarioFile: o.scenarioFile,
        apply: o.apply,
      });
      if (!res.hasChanges) {
        console.log("No renderConfig changes to promote.");
        return;
      }
      process.stdout.write(res.diff);
      if (res.applied) {
        console.error(`Applied ${res.changedKeys.length} change(s) to ${res.file}.`);
      } else {
        console.error(
          `Dry run (${res.changedKeys.length} change(s): ${res.changedKeys.join(", ")}). Re-run with --apply to write.`,
        );
      }
    }),
);

const init = command(
  "init",
  "Write an example scenario file",
  {
    file: Argument.String("file").pipe(
      Argument.withDescription('file to create (default: "scenario.ts")'),
      Argument.withDefault("scenario.ts"),
    ),
  },
  (o) =>
    Effect.sync(() => {
      const file = o.file;
      writeFileSync(
        resolve(file),
        `import { defineScenario } from "${packageImport(file)}";

export default defineScenario(
  {
    name: "demo",
    viewport: { width: 1920, height: 1080, deviceScaleFactor: 2 },
    output: { width: 1920, height: 1080, fps: 60 },
    // browser: { storageState: "./state.json" },
  },
  async (s) => {
    await s.goto("http://localhost:3000");
    // Setup steps here are not recorded.
    await s.startRecording();
    await s.wait(600);
    await s.click("text=Get started");
    await s.type("input[name=email]", "hello@example.com", { wpm: 240 });
    await s.zoom("form", { scale: 1.6 });
    await s.wait(1200);
    await s.zoomOut();
    await s.stopRecording();
  },
);
`,
      );
      console.log(`Wrote ${resolve(file)}`);
    }),
);

const GUIDE = `screenplay in one screen

THE LOOP (no scenario file, no selectors, no probe scripts)
  screenplay do goto http://localhost:3000/projects        # first command starts the browser
  screenplay do click 6                                    # a number from the view below
  screenplay do type 5 "acme-prod"
  screenplay do wait-for "Deployed" --timeout 120000       # slow server step
  screenplay do zoom 14                                    # camera only
  screenplay do zoom-out
  screenplay do spotlight 14                               # dim everything else; spotlight-off ends it
  screenplay do callout 14 "Your balance"                  # a label pointing at it; callout-off ends it
  screenplay do redact css=.customer-name                  # hide every match in the video and the views
  screenplay do caption "Projects deploy in seconds"       # text over the video; caption with no text clears it
  screenplay do select 9 "Frankfurt"                       # an option by value or label; label=…, value=…, index=2
  screenplay do upload 11 ./logo.png                       # the file input, its label, or the button that opens a chooser
  screenplay do dblclick 4                                 # also: drag <from> <to>
  screenplay do lapse 8                                    # the steps until \`do end\` play 8x faster; \`do trim\` shortens them
  screenplay session export demo.ts              # replays the path to prove it, then writes it
  screenplay record demo.ts                      # -> output.mp4

  Logged-in app: add --scenario <file with explore.setup or browser.storageState> to the FIRST command. It logs in once.

SEVERAL STEPS AT ONCE
  When you already know the next targets, send them as one script instead of one \`do\` each:
      screenplay run - <<'EOF'
      await s.type("project name", "acme-prod");
      await s.click("create project");
      await s.waitFor("Deployed", { timeout: 120000 });
      EOF
  Each s call is the same journaled step as \`screenplay do\`. It prints one line per step, what the
  script printed, and the view at the end. A failed step stops the script and names its line.

SEEING THE PAGE
  \`screenplay look\` and every \`screenplay do\` that lands on a new page or opens a dialog print the VIEW:
  every element on screen, numbered, grouped by region (header, nav, sidebar, main, dialog),
  with what the markup says it does:
      12 link "Projects" → /projects [current]
      31 button "More" [icon ellipsis] (opens menu)
      40 switch "Email alerts" [off]
  and the path of a screenshot with the same numbers drawn on it (view: /tmp/screenplay-view-…/007-step7.jpg).
  Open the screenshot when the text is not enough: icons, layout, what a chart shows.
  Off-screen content is summarised as its headings; \`scroll-to <n>\` or \`look --all\`.
  Other steps print only what changed: + new elements (with their numbers), - removed,
  ~ state changes, alerts, page errors (!). Numbers always refer to the latest view.

TARGETS
  12                       a number from the latest view (a control literally named "2": button:2)
  "new project"            plain words, best match wins; --nth 2 picks another; --role button narrows
  button:Create            role:name        text=Deployed     css=.monaco-editor     640,360
  The export never writes numbers: each becomes a role+name address that survives a replay.
  Several identical elements (three "Delete" buttons)? The error lists text that sets each apart.

EXPLORING VS RECORDING
  Click around freely. Steps that end up back where they started (open a menu, close it; visit
  a page, come back) are detours and are left out of the export automatically.
  screenplay mark setup           unrecorded setup begins (get the app into the state the video starts from)
  screenplay mark start           the recording begins; with no setup mark, everything before was looking around
  screenplay journal              where each step landed    screenplay journal drop 5-8 | keep 6 | setup 3 | clear

EXPORTING INTO AN EXISTING FILE
  Steps live between "// screenplay:steps-begin" and "// screenplay:steps-end". A re-export replaces only
  that block; config, helpers and login around it are kept. To add steps to a hand-written
  scenario (one with your login), put those two lines in its body and export into it.
  Setup steps use their own pair before startRecording(): "// screenplay:setup-begin" / "// screenplay:setup-end".
  Refused: no markers, hand-edited block, or --force on the file the session logged in from.
  screenplay record reviews each take: steps.jpg (one labelled frame per step), a keyframe sheet, and warnings.
  screenplay dry-run paces the page exactly like a recording without capturing; worth it only when a take is costly to redo.
  A video over 60 s goes in chapters: s.chapter("Name", { setup }, async () => { ... }) records each as a
  take of its own. A failed chapter keeps the others and prints the command that records it again:
  screenplay record demo.ts --chapter 3 (or --from 3) records into the newest take and keeps the rest.

WHEN SOMETHING FAILS
  The error shows the closest elements and what the page says (headings, alerts, text).
  "login page" or "not found" in that text means the wrong URL or no auth, not a wrong name.
  Nothing hangs: commands give up with a non-zero exit code. Do not wrap them in long timeouts.

MCP
  \`screenplay mcp\` serves all of this as MCP tools, code first: a screenplay_run script (with s, journal and state)
  does the looking, the steps and the export; screenplay_record, screenplay_dry_run, screenplay_start and
  screenplay_stop do the rest. \`screenplay mcp --tools all\` adds the per-step screenplay_do, screenplay_look, … tools.
  Each reply carries the screenshot itself, so one call acts and shows the page.
  SCREENPLAY_SESSION_PORT=9322 gives a second agent on the same machine its own browser, profile and journal.

THE LOOK (after the export works)
  Edit the exported file's config: viewport/deviceScaleFactor (capture), output (video size,
  fps), frame (padding, background, radius), cursor, zoom, keys. \`screenplay render <dir>\` restyles
  an existing capture without recording again, and the capture keeps that look for later renders
  (--reset-look drops it). For a sharp 4K output, capture at dpr 3.
  \`screenplay preview <dir>\` opens a take in the native GPU preview (macOS on Apple Silicon).
  Several files from one render: repeat -o (demo.mp4, demo.gif), and add --preset readme, webp, github,
  landscape, vertical, square, portrait or phone for a file shaped for where it goes. output.maxBytes
  ("10MB") keeps a file under a size limit; a GIF or WebP has 10 MB unless it says otherwise, and
  false lifts it. -o captions.vtt (or .srt) writes the captions as subtitles without drawing.
  A zoom, caption or spotlight in the wrong place needs no new take: render lists them,
  \`screenplay frame <dir> --at <s>\` draws the page and lists its named elements, and --config
  '{"edits":[{"zoom":2,"remove":true},{"zoom":{"role":"group","name":"Live deployment"},
  "step":3,"hold":2},{"caption":1,"text":"..."}]}' changes, adds or removes them.
  Waits play in real time unless wrapped: s.lapse(8, () => ...) or s.trim(() => ...).
`;

const mcp = Command.make(
  "mcp",
  {
    tools: Flag.Literals("tools", ["code", "all"]).pipe(
      Flag.withDescription(
        "code: screenplay_run and the four tools a script should not do (the default). all: the per-step tools too, for a host that runs its own code mode",
      ),
      Flag.withDefault("code" as const),
    ),
  },
  ({ tools }) =>
    Effect.gen(function* () {
      const { mcpServer } = yield* Effect.promise(() => import("./mcp.js"));
      yield* mcpServer(tools);
    }),
).pipe(
  Command.withDescription(
    "Run screenplay as a local MCP server over stdio. It launches Chrome itself; an agent drives the page with one screenplay_run script per turn, and each reply ends with the numbered view and its screenshot",
  ),
);

const guide = Command.make("guide", {}, () => Console.log(GUIDE)).pipe(
  Command.withDescription(
    "The whole agent workflow on one screen. Read this instead of the source",
  ),
);

const help = Command.make(
  "help",
  {
    command: Argument.String("command").pipe(
      Argument.withDescription("the command, e.g. do or session export"),
      Argument.variadic(),
    ),
  },
  ({ command }) => Effect.suspend(() => main([...command, "--help"])),
).pipe(Command.withDescription("display help for command"));

function progress(done: number, total: number) {
  process.stderr.write(`\r  frame ${done}/${total}`);
  if (done === total) process.stderr.write("\n");
}

const captureHumanCmd = command(
  "capture-human",
  "Launch a headed Chromium recorder bar and emit a clean .ts scenario from your walkthrough",
  {
    url: Argument.String("url").pipe(Argument.withDescription("starting URL to open")),
    out: value("out", "file", "output scenario .ts file path", "o"),
    name: value("name", "name", "scenario name"),
    ...shared,
  },
  (o) =>
    Effect.gen(function* () {
      const [{ captureHuman }, { packageImport }] = yield* Effect.promise(() =>
        Promise.all([import("./authoring/capture-human.js"), import("./package-import.js")]),
      );
      const overrides = yield* parseOverrides(o);
      const outFile = o.out ?? `${(o.name ?? "walkthrough").replace(/[^a-z0-9._-]+/gi, "-")}.ts`;
      const res = yield* captureHuman({
        url: o.url,
        outFile,
        name: o.name,
        config: overrides,
        pkg: packageImport(resolve(outFile)),
        log,
      });
      console.log(
        JSON.stringify(
          {
            file: res.outFile,
            steps: res.steps.length,
            maskedInputs: res.maskedCount,
          },
          null,
          2,
        ),
      );
    }),
);

const devCmd = command(
  "dev",
  "Watch a scenario and its local imports; fast re-render look edits and re-record from changed steps",
  {
    scenario: Argument.String("scenario").pipe(Argument.withDescription("scenario .ts/.js file")),
    ...shared,
    out: value("out", "dir", "take output directory", "o"),
    draft: on("draft", "render quick drafts during dev watch"),
    noRender: off("no-render", "skip rendering after capture"),
    noSession: off("no-session", "launch a fresh browser instead of a tab of the running session"),
  },
  (o) =>
    Effect.gen(function* () {
      const { devWatch } = yield* Effect.promise(() => import("./authoring/dev-watch.js"));
      const overrides = yield* parseOverrides(o);
      yield* devWatch({
        scenarioFile: o.scenario,
        outDir: o.out,
        config: overrides,
        draft: o.draft || undefined,
        noRender: o.noRender || undefined,
        session: !o.noSession,
        log,
      });
    }),
);

const healCmd = command(
  "heal",
  "Propose or verify-and-apply safe selector repairs for a broken scenario target",
  {
    scenario: Argument.String("scenario").pipe(Argument.withDescription("scenario .ts/.js file")),
    ...shared,
    apply: on("apply", "verify the repaired scenario replays cleanly, then save the patch"),
    take: value("take", "dir", "previous take directory containing layout.jsonl"),
    minConfidence: numeric(
      "min-confidence",
      "0..1",
      "minimum confidence score required to propose a repair (default 0.62)",
      Positive,
    ).pipe(Flag.optional),
    noSession: off("no-session", "launch a fresh browser instead of a tab of the running session"),
  },
  (o) =>
    Effect.gen(function* () {
      const { healScenario } = yield* Effect.promise(() => import("./authoring/heal.js"));
      const overrides = yield* parseOverrides(o);
      const res = yield* healScenario({
        scenarioFile: o.scenario,
        apply: o.apply || undefined,
        takeDir: o.take,
        minConfidence: o.minConfidence,
        config: overrides,
        session: !o.noSession,
        log,
      });
      console.log(JSON.stringify(res, null, 2));
      if (res.status === "refused") process.exitCode = 1;
    }),
);

const cli = Command.make("screenplay").pipe(
  Command.withDescription(pkg.description),
  Command.withSubcommands([
    record,
    sanitizeCommand,
    captureHumanCmd,
    devCmd,
    healCmd,
    sessionCmd,
    doCmd,
    run,
    look,
    mark,
    journal,
    find,
    explore,
    importTrace,
    importMaestro,
    render,
    renderBatchCommand,
    lintCommand,
    compareCommand,
    exportTourCommand,
    preview,
    promoteEditsCommand,
    frame,
    previewSheetCommand,
    dryRun,
    login,
    doctor,
    setup,
    init,
    mcp,
    guide,
    help,
  ]),
);

/** `--version` prints the bare version, as scripts that read it expect. */
const Version = GlobalFlag.Action({
  flag: Flag.Boolean("version").pipe(
    Flag.withAlias("V"),
    Flag.withoutNegation,
    Flag.withDescription("output the version number"),
    Flag.withDefault(false),
  ),
  run: (_, { version }) => Console.log(version),
});

/** A parse error on one line. effect/cli puts "Did you mean this?" and each suggestion on lines of their own. */
const oneLine = (error: CliError.NonShowHelpErrors) => {
  const [what] = error.message.split("\n\n");
  const suggestions = "suggestions" in error ? error.suggestions : [];
  return suggestions.length ? `${what}. Did you mean ${suggestions.join(" or ")}?` : what;
};

/** Switches take an optional `=value` (see `on`), which help shows as `[=boolean]`. Bare, as they always were, they read better. */
const bareSwitches = (doc: HelpDoc.HelpDoc): HelpDoc.HelpDoc => ({
  ...doc,
  flags: doc.flags.map((f) => (f.type === "[=boolean]" ? { ...f, type: "boolean" } : f)),
});

/**
 * Where the parser's own output goes. A usage mistake prints what was wrong and where to read the
 * usage, on stderr, and nothing on stdout, which callers read as JSON. Help asked for goes to
 * stdout. A command that needs a subcommand and got none (`screenplay`, `screenplay session`) is
 * a usage mistake too: its help goes to stderr, and it exits 1, as it always has.
 */
const Usage: CliOutput.Presenter = {
  present: (event) => {
    switch (event._tag) {
      case "InvalidInvocation":
        return Console.error(
          [
            ...event.errors.map(oneLine),
            `Run \`${event.commandPath.join(" ")} --help\` for usage.`,
          ].join("\n"),
        );
      case "Help":
        if (event.reason === "Requested")
          return CliOutput.defaultPresenter.present({
            ...event,
            helpDoc: bareSwitches(event.helpDoc),
          });
        return Effect.gen(function* () {
          const { canColor } = yield* TerminalCapabilities.TerminalCapabilities;
          process.exitCode = 1;
          yield* Console.error(
            CliOutput.defaultFormatter({ colors: canColor }).formatHelpDoc(
              bareSwitches(event.helpDoc),
            ),
          );
        });
      case "Version":
        return CliOutput.defaultPresenter.present(event);
    }
  },
};

/** The CLI as an Effect: parses argv and runs the command. */
const main = (
  argv: ReadonlyArray<string>,
): Effect.Effect<void, unknown, Layer.Success<typeof MainLayer>> =>
  Command.runWith(cli, { version: pkg.version })(
    argv[0] === "--sanitize-take" ? ["sanitize-take", ...argv.slice(1)] : argv,
  ).pipe(Effect.provideService(CliOutput.Presenter, Usage));

// No discovery command may hang silently: a stuck page is a failure, reported as one.
const BUDGETS: Record<string, number> = { find: 60, explore: 120, look: 60 };
const budget = Number(process.env.SCREENPLAY_BUDGET ?? BUDGETS[process.argv[2] ?? ""] ?? 0);
if (budget > 0) {
  setTimeout(() => {
    console.error(
      `screenplay ${process.argv[2]} gave up after ${budget}s: the page never became ready. Raise with SCREENPLAY_BUDGET=<seconds> if the app is really that slow.`,
    );
    process.exit(124);
  }, budget * 1000).unref();
}

/**
 * The signal that stopped the CLI. `runMain` interrupts on SIGINT and SIGTERM alike, so this
 * listener, added before its own, keeps the name: a take says which one stopped it, and SIGTERM
 * exits 143 rather than 130.
 *
 * `runMain` only interrupts again on a second signal, and the first may be waiting on a browser
 * or session that stopped answering. So a second one ends the process here, at once: the runs
 * still open keep what they can without waiting, and say what was left unsaved. A browser the
 * run launched goes with the process.
 */
let stoppedBy: NodeJS.Signals | undefined;
const lastWords = new Set<LastWord>();
const noteSignal = (signal: NodeJS.Signals) => {
  if (!stoppedBy) return void (stoppedBy = signal);
  console.error(secondSignal(signal, lastWords));
  process.exit(signalExitCode(signal));
};
process.on("SIGINT", noteSignal);
process.on("SIGTERM", noteSignal);

/** What every command runs with, provided once. */
const MainLayer = Layer.mergeAll(
  NodeServices.layer,
  CliConfig.layer({ builtIns: [GlobalFlag.Help, Version] }),
  // `render`'s services: compositor/render.ts's RenderLayer, built from these modules because
  // importing render.ts here would load Playwright on every start, `--version` included.
  Ffmpeg.layer,
  NodeWorkerPlatform.layerPlatform,
  Layer.succeed(StoppedBy, () => stoppedBy),
  Layer.succeed(LastWords, lastWords),
  // Signals interrupt the command, whose scope closes the browser after the take is saved.
  Layer.succeed(PlaywrightSignals, false),
);

// Failures print themselves above: the CLI's own messages, or the stack of a failed command.
NodeRuntime.runMain(main(process.argv.slice(2)).pipe(Effect.provide(MainLayer)), {
  disableErrorReporting: true,
  teardown: (exit, onExit) => {
    process.off("SIGINT", noteSignal);
    process.off("SIGTERM", noteSignal);
    Runtime.defaultTeardown(exit, (code) =>
      onExit(code === 130 ? signalExitCode(stoppedBy) : code),
    );
  },
});
