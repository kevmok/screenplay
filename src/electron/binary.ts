/**
 * Which binary an `app` path means, whether it is Electron, and where its fuses are. macOS takes a
 * `.app` bundle or the binary inside it; Windows takes the `.exe`.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { Effect, Schema } from "effect";
import { BrowserError, messageOf } from "../errors.js";

/** An Electron app, found on disk. */
export interface AppBinary {
  /** The binary to start. */
  exe: string;
  /** The `.app` bundle, on macOS. */
  bundle?: string;
  /** The file the fuse wire is in: the Electron Framework on macOS, the exe on Windows. */
  fuseFile: string;
  /** The app's name, as its bundle or exe gives it. */
  name: string;
  /** Electron's version, when the app says it. */
  electron?: string;
}

const BundleInfo = Schema.Struct({
  CFBundleExecutable: Schema.String,
  CFBundleName: Schema.optional(Schema.String),
  CFBundleDisplayName: Schema.optional(Schema.String),
});
const FrameworkInfo = Schema.Struct({ CFBundleVersion: Schema.optional(Schema.String) });

/** A property list as JSON, through `plutil`, which every Mac has. */
const readPlist = <S extends Schema.Codec<unknown, unknown>>(file: string, schema: S) =>
  Effect.try({
    try: () =>
      JSON.parse(
        execFileSync("plutil", ["-convert", "json", "-o", "-", file], {
          encoding: "utf8",
          timeout: 5000,
        }),
      ) as unknown,
    catch: (cause) =>
      new BrowserError({ message: `Could not read ${file}: ${messageOf(cause)}`, cause }),
  }).pipe(
    Effect.flatMap((json) =>
      Schema.decodeUnknownEffect(schema)(json).pipe(
        Effect.mapError(
          (e) => new BrowserError({ message: `${file} is not as expected: ${e.message}` }),
        ),
      ),
    ),
  );

const notFound = (path: string, what: string) =>
  new BrowserError({ message: `No app at ${path}. app.path names ${what}.` });

/** A macOS app: its bundle, its binary, and the Electron Framework that holds its fuses. */
const macApp = Effect.fnUntraced(function* (path: string) {
  const given = resolve(path);
  if (!existsSync(given)) return yield* notFound(path, "the app's .app bundle or the binary in it");
  // The binary inside a bundle sits at X.app/Contents/MacOS/<name>.
  const bundle = statSync(given).isDirectory()
    ? given
    : basename(dirname(given)) === "MacOS" && dirname(dirname(dirname(given))).endsWith(".app")
      ? dirname(dirname(dirname(given)))
      : undefined;
  if (!bundle || !existsSync(join(bundle, "Contents", "Info.plist")))
    return yield* new BrowserError({
      message: `${path} is not a macOS app: app.path names an .app bundle, or the binary in its Contents/MacOS folder.`,
    });
  const info = yield* readPlist(join(bundle, "Contents", "Info.plist"), BundleInfo);
  const exe = statSync(given).isDirectory()
    ? join(bundle, "Contents", "MacOS", info.CFBundleExecutable)
    : given;
  const framework = join(bundle, "Contents", "Frameworks", "Electron Framework.framework");
  if (!existsSync(framework))
    return yield* new BrowserError({
      message: `${basename(bundle)} is not an Electron app: it has no Electron Framework. screenplay records Electron apps such as VS Code; other desktop apps are not supported yet.`,
    });
  const version = yield* readPlist(join(framework, "Resources", "Info.plist"), FrameworkInfo).pipe(
    // The version is only reported; an app whose framework doesn't say it still launches.
    Effect.catchTag("BrowserError", () => Effect.succeed({ CFBundleVersion: undefined })),
  );
  return {
    exe,
    bundle,
    fuseFile: join(framework, "Electron Framework"),
    name: info.CFBundleDisplayName ?? info.CFBundleName ?? basename(bundle, ".app"),
    electron: version.CFBundleVersion,
  } satisfies AppBinary;
});

/**
 * A Windows app: its exe, which holds the fuses, beside the `resources` folder with the app's
 * `app.asar` or `app` folder in it.
 */
const windowsApp = Effect.fnUntraced(function* (path: string) {
  const exe = resolve(path);
  if (!existsSync(exe) || !statSync(exe).isFile() || !exe.toLowerCase().endsWith(".exe"))
    return yield* notFound(path, "the app's .exe");
  const hasApp = (dir: string) =>
    ["app.asar", "app", "default_app.asar"].some((f) => existsSync(join(dir, "resources", f)));
  const folder = dirname(exe);
  // Recent Electron Windows distributions (including VS Code) keep resources and runtime DLLs
  // in a versioned directory beside the exe. Refuse ambiguity instead of reporting an old build.
  const candidates = hasApp(folder)
    ? [folder]
    : readdirSync(folder, { withFileTypes: true })
        .filter((d) => d.isDirectory() && /^[a-f\d]{10}$/i.test(d.name))
        .map((d) => join(folder, d.name))
        .filter(hasApp);
  // An app ships its code as app.asar or an app folder; the plain Electron runs default_app.asar.
  if (candidates.length !== 1)
    return yield* new BrowserError({
      message: candidates.length
        ? `${basename(exe)} has several versioned Electron resource folders; screenplay can't tell which version it runs.`
        : `${basename(exe)} is not an Electron app: there is no resources\\app.asar or resources\\app beside it or in a versioned runtime folder. screenplay records Electron apps such as VS Code; other desktop apps are not supported yet.`,
    });
  let electron: string | undefined;
  try {
    // The exe's ProductVersion is often the app's version, not Electron's. Its bundled version
    // file reports the runtime without starting it (even --version can show an app's window).
    const version = readFileSync(join(candidates[0], "version"), "utf8").trim();
    if (/^v?\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(version)) electron = version.replace(/^v/, "");
  } catch {
    // Optional diagnostic metadata; fuses are still checked from the exe itself.
  }
  return { exe, fuseFile: exe, name: basename(exe, ".exe"), electron } satisfies AppBinary;
});

/** The Electron app an `app.path` names on this OS. */
export const findApp = (
  path: string,
  platform: NodeJS.Platform = process.platform,
): Effect.Effect<AppBinary, BrowserError> =>
  platform === "win32" ? windowsApp(path) : macApp(path);
