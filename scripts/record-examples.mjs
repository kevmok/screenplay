#!/usr/bin/env node
// Records every scenario in examples/ against the demo app, and renders each take into the files
// docs/media holds for the README. Run it with `bun run examples:record`.
//
//   --only hero,restyle   record only these examples
//   --takes <dir>         where the takes and the summary go (default: recordings/examples)
//   --media <dir>         where the README's files go (default: docs/media)
//   --dpr <n>             capture at this device scale instead of the examples' own 2x
//   --concurrency <n>     number of examples to record and render in parallel (default: 2)
//
// It serves examples/demo-app on port 4383 itself, or uses a server already there that serves the
// same files. A take that fails leaves its files in docs/media as they were, gets a steps.jpg from a
// dry run that shows the failing step, and makes the script exit 1. The summary, summary.md and
// summary.json in the takes folder, lists each take, its warnings and the files it changed.
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
  copyFileSync,
  appendFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cli = join(root, "dist", "cli.js");
const ffmpeg = createRequire(import.meta.url)("ffmpeg-static");
const PORT = 4383;

// ---------------------------------------------------------------------------
// What docs/media holds, by the example it comes from. Adding an example is one line here.
// An example with no line is still recorded, to prove it works, and makes no file.
// ---------------------------------------------------------------------------

/** A GIF of the take, drawn by screenplay. Frame rates and colours are the ones the README's GIFs were made with. */
const gif = (file, settings) => ({
  file,
  take: true,
  batch: { config: { output: { gif: settings } } },
  make: async (t, out, ex) => {
    await render(t, [out], { output: { gif: settings } }, [], ex.warnings);
  },
});

/** The `readme` preset's GIF of the take: 960 px at 20 fps, kept under GitHub's 10 MB image limit. */
const readme = (file) => ({
  file,
  take: true,
  make: async (t, out, ex) => {
    await render(t, [], undefined, [`readme=${out}`], ex.warnings);
  },
});

/** The take's video in its own look, and the keyframe sheet that render writes beside it. */
const video = (file, keyframes) => ({
  file,
  take: true,
  batch: {
    extra: (out, rendered) => ({ [keyframes]: keyframesFor(out, rendered) }),
  },
  make: async (t, out, ex) => {
    const rendered = await render(t, [out], undefined, [], ex.warnings);
    return { [keyframes]: keyframesFor(out, rendered) };
  },
});

/** A file the take itself wrote, such as steps.jpg. */
const fromTake = (file, name) => ({
  file,
  take: true,
  make: async (t, out) => copyFileSync(join(t, name), out),
});

/**
 * One take in three looks at once: the default, a dark macOS window on orange with a large cursor,
 * and a vertical crop. Each is drawn without loss, then laid out on one 960x540 GIF by ffmpeg.
 */
const restyleGrid = (file) => ({
  file,
  take: true,
  make: async (t, out, ex) => {
    const panel = (name) => join(t, `panel-${name}.mp4`);
    const lossless = (extra = {}) => ({
      ...extra,
      output: { ...extra.output, fps: 30, lossless: true },
    });
    await render(t, [panel("default")], lossless(), [], ex.warnings);
    await render(
      t,
      [panel("dark")],
      lossless({
        frame: {
          window: { style: "macos", dark: true },
          background: "linear-gradient(135deg, #fde68a, #f97316)",
        },
        cursor: { size: "xl" },
      }),
      [],
      ex.warnings,
    );
    await render(
      t,
      [panel("vertical")],
      lossless({ output: { width: 1080, height: 1920 }, frame: { fit: "fill" } }),
      [],
      ex.warnings,
    );
    const grid = join(t, "panel-grid.mp4");
    await run(ffmpeg, [
      "-v",
      "error",
      "-y",
      "-i",
      panel("default"),
      "-i",
      panel("dark"),
      "-i",
      panel("vertical"),
      "-filter_complex",
      "color=c=0x14161c:s=960x540:r=30[bg];[0:v]scale=464:261:flags=lanczos[a];[1:v]scale=464:261:flags=lanczos[b];[2:v]scale=304:540:flags=lanczos[c];" +
        "[bg][a]overlay=88:0:shortest=1[t1];[t1][b]overlay=88:279[t2];[t2][c]overlay=568:0",
      "-c:v",
      "libx264",
      "-qp",
      "0",
      "-pix_fmt",
      "yuv444p",
      grid,
    ]);
    const scale = "fps=24,scale=960:-2:flags=lanczos";
    const palette = join(t, "panel-palette.png");
    await run(ffmpeg, [
      "-v",
      "error",
      "-y",
      "-i",
      grid,
      "-vf",
      `${scale},palettegen=stats_mode=diff:max_colors=128`,
      "-frames:v",
      "1",
      "-update",
      "1",
      palette,
    ]);
    await run(ffmpeg, [
      "-v",
      "error",
      "-y",
      "-i",
      grid,
      "-i",
      palette,
      "-filter_complex",
      `[0:v]${scale}[x];[x][1:v]paletteuse=dither=none:diff_mode=rectangle`,
      "-loop",
      "0",
      out,
    ]);
  },
});

/** The numbered view `screenplay do` returns, taken in a session started with this example's browser. */
const view = (file, url, steps) => ({
  file,
  take: false,
  make: (_t, out, ex) => sessionView(ex, url, steps, out),
});

const MEDIA = {
  // The browser the others share. Not a take of its own: the view is taken in a session with it.
  harbor: [
    view("view.jpg", "http://harbor.localhost:4383/#/p/dashboard", [
      ["click", "promote dark-mode"],
    ]),
  ],
  hero: [
    gif("hero.gif", { fps: 15, colors: 96 }),
    video("hero.mp4", "keyframes.jpg"),
    fromTake("steps.jpg", "steps.jpg"),
  ],
  spotlight: [gif("spotlight.gif", { fps: 18, colors: 128 })],
  "long-wait": [gif("long-wait.gif", { fps: 24, colors: 128 })],
  restyle: [restyleGrid("restyle.gif")],
  // 9:16, so 720 px tall is all a README needs.
  phone: [gif("phone.gif", { fps: 18, colors: 128, size: 720 })],
  secrets: [readme("secrets.gif")],
};

// ---------------------------------------------------------------------------

const { values: opts } = parseArgs({
  options: {
    only: { type: "string" },
    takes: { type: "string", default: join(root, "recordings", "examples") },
    media: { type: "string", default: join(root, "docs", "media") },
    dpr: { type: "string" },
    concurrency: { type: "string", default: "2" },
    help: { type: "boolean", short: "h" },
  },
});
if (opts.help) {
  console.log(
    readFileSync(fileURLToPath(import.meta.url), "utf8")
      .split("\n")
      .slice(1, 14)
      .map((l) => l.replace(/^\/\/ ?/, ""))
      .join("\n"),
  );
  process.exit(0);
}
if (!existsSync(cli))
  fail(
    "dist/cli.js is missing. Run `bun run build` first, or use `bun run examples:record`, which builds.",
  );
if (opts.dpr !== undefined && !(Number(opts.dpr) > 0))
  fail(`--dpr takes a number above 0, not ${opts.dpr}.`);
const concurrency = Number(opts.concurrency);
if (!Number.isInteger(concurrency) || concurrency < 1)
  fail(`--concurrency takes a positive integer, not ${opts.concurrency}.`);

const takesDir = resolve(opts.takes);
const mediaDir = resolve(opts.media);
const examples = readdirSync(join(root, "examples"))
  .filter((f) => f.endsWith(".ts"))
  .map((f) => basename(f, ".ts"))
  .sort();
for (const name of Object.keys(MEDIA))
  if (!examples.includes(name))
    fail(
      `MEDIA in scripts/record-examples.mjs names examples/${name}.ts, which does not exist. Rename or remove its line.`,
    );
const only = opts.only
  ?.split(",")
  .map((s) => s.trim())
  .filter(Boolean);
for (const name of only ?? [])
  if (!examples.includes(name))
    fail(`--only: there is no examples/${name}.ts. The examples are ${examples.join(", ")}.`);
const chosen = only ? examples.filter((n) => only.includes(n)) : examples;

mkdirSync(takesDir, { recursive: true });
mkdirSync(mediaDir, { recursive: true });
const sessionPort = process.env.SCREENPLAY_SESSION_PORT || "9473";
const server = await serveDemoApp();
const started = Date.now();
const results = Array.from({ length: chosen.length });
/** Serialize session views that share `sessionPort`. */
let sessionLock = Promise.resolve();
try {
  let nextIdx = 0;
  const workerCount = Math.min(concurrency, Math.max(1, chosen.length));
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIdx < chosen.length) {
        const idx = nextIdx++;
        results[idx] = await recordExample(chosen[idx]);
      }
    }),
  );
} finally {
  server?.close();
}
const summary = writeSummary(results, (Date.now() - started) / 1000);
console.log(summary);
process.exitCode = results.some((r) => r.status === "failed") ? 1 : 0;

// ---------------------------------------------------------------------------

async function recordExample(name) {
  const scenario = join("examples", `${name}.ts`);
  const makers = MEDIA[name] ?? [];
  const take = join(takesDir, name);
  rmSync(take, { recursive: true, force: true });
  mkdirSync(take, { recursive: true });
  const result = {
    example: name,
    scenario,
    take: rel(take),
    status: "ok",
    warnings: [],
    files: [],
    seconds: 0,
  };
  const ex = { name, scenario, warnings: result.warnings };
  const t0 = Date.now();
  log(`\n== ${name}`);
  try {
    if (!makers.length || makers.some((m) => m.take)) {
      const args = [
        "record",
        scenario,
        "--no-session",
        "--no-render",
        "-o",
        take,
        ...(opts.dpr ? ["--dpr", opts.dpr] : []),
      ];
      const rec = await cli_(args, join(take, "record.log"));
      if (rec.code !== 0) return await failedTake(result, take, scenario, rec);
      result.warnings.push(...(lastJson(rec.stdout)?.warnings ?? []));
    }
    if (!makers.length)
      result.note = `No file in ${rel(mediaDir)} comes from this example. Add a line for it to MEDIA in scripts/record-examples.mjs.`;
    // Every file is made in the take folder first, so a failure halfway leaves docs/media as it was.
    const made = [];
    // Batch compatible multi-output makers (e.g. hero.gif + hero.mp4) into one `render` invocation.
    const batchable = makers.filter((m) => m.batch);
    const others = makers.filter((m) => !m.batch);
    if (batchable.length > 1) {
      const outs = batchable.map((m) => join(take, m.file));
      let mergedConfig = undefined;
      for (const m of batchable) {
        if (m.batch.config) mergedConfig = mergeConfig(mergedConfig ?? {}, m.batch.config);
      }
      const rendered = await render(take, outs, mergedConfig, [], result.warnings);
      for (let i = 0; i < batchable.length; i++) {
        const m = batchable[i];
        const out = outs[i];
        made.push([m.file, out]);
        if (m.batch.extra) made.push(...Object.entries(m.batch.extra(out, rendered)));
      }
    } else {
      others.unshift(...batchable);
    }
    for (const m of others) {
      const out = join(take, m.file);
      const extra = (await m.make(take, out, ex)) ?? {};
      made.push([m.file, out], ...Object.entries(extra));
    }
    for (const [file, from] of made) {
      const to = join(mediaDir, file);
      const before = existsSync(to) ? readFileSync(to) : undefined;
      const after = readFileSync(from);
      copyFileSync(from, to);
      result.files.push({
        file: rel(to),
        bytes: after.length,
        change: !before ? "added" : before.equals(after) ? "same" : "changed",
      });
    }
  } catch (e) {
    result.status = "failed";
    result.error = e instanceof Error ? e.message : String(e);
    result.stepsSheet ??= existsSync(join(take, "steps.jpg"))
      ? rel(join(take, "steps.jpg"))
      : undefined;
  } finally {
    result.seconds = Math.round((Date.now() - t0) / 100) / 10;
    log(`   ${result.status} in ${result.seconds}s`);
  }
  return result;
}

/**
 * A take that failed writes no steps.jpg, so a dry run goes through the same steps at the same pace
 * and screenshots each one, the failing one included.
 */
async function failedTake(result, take, scenario, rec) {
  result.status = "failed";
  result.error = errorText(rec.stderr);
  const dry = await cli_(
    ["dry-run", scenario, "--no-session", "-o", take, ...(opts.dpr ? ["--dpr", opts.dpr] : [])],
    join(take, "dry-run.log"),
  );
  const res = lastJson(dry.stdout);
  if (res?.contactSheet && existsSync(res.contactSheet)) {
    copyFileSync(res.contactSheet, join(take, "steps.jpg"));
    result.stepsSheet = rel(join(take, "steps.jpg"));
    result.failedStep = res.steps;
  }
  if (res?.error) result.error = res.error;
  else if (dry.code === 0)
    result.note =
      "The dry run passed, so the take failed on something that does not happen every run, such as timing.";
  return result;
}

async function sessionView(ex, url, steps, out) {
  let release;
  const prev = sessionLock;
  sessionLock = new Promise((r) => (release = r));
  await prev;
  try {
    const env = { SCREENPLAY_SESSION_PORT: sessionPort };
    const profile = join(takesDir, ex.name, "session-profile");
    const log_ = join(takesDir, ex.name, "session.log");
    const start = await cli_(
      ["session", "start", "--scenario", ex.scenario, "--url", url, "--profile", profile],
      log_,
      env,
    );
    if (start.code !== 0 || lastJson(start.stdout)?.status !== "started")
      throw new Error(`The session did not start:\n${start.stdout}${errorText(start.stderr)}`);
    try {
      let shot;
      for (const [verb, ...args] of steps) {
        const done = await cli_(["do", verb, ...args], log_, env);
        if (done.code !== 0)
          throw new Error(
            `do ${verb} ${args.join(" ")} failed:\n${done.stdout}${errorText(done.stderr)}`,
          );
        shot = /^view: (.+?\.jpg)/m.exec(done.stdout)?.[1];
      }
      if (!shot) throw new Error("The session's reply named no view screenshot.");
      copyFileSync(shot, out);
    } finally {
      await cli_(["session", "stop"], log_, env);
      rmSync(profile, { recursive: true, force: true });
    }
  } finally {
    release();
  }
}

function mergeConfig(base, over) {
  const out = { ...base };
  for (const [k, v] of Object.entries(over)) {
    if (v && typeof v === "object" && !Array.isArray(v) && out[k] && typeof out[k] === "object")
      out[k] = mergeConfig(out[k], v);
    else out[k] = v;
  }
  return out;
}

function keyframesFor(out, rendered) {
  const fromJson =
    rendered?.outputs?.find((o) => o.video && resolve(o.video) === resolve(out))?.keyframes ??
    (rendered?.video && resolve(rendered.video) === resolve(out) ? rendered.keyframes : undefined);
  if (fromJson) return fromJson;
  const ext = extname(out).slice(1);
  const disambiguated = out.replace(/\.[^.]+$/, `-${ext}-keyframes.jpg`);
  if (ext && existsSync(disambiguated)) return disambiguated;
  return out.replace(/\.[^.]+$/, "-keyframes.jpg");
}

/** Render a take into `outs` from its recorded look, with `config` on top, and a file for each of `presets` (`name=file`). */
async function render(take, outs, config, presets = [], warnings = []) {
  const args = [
    "render",
    take,
    "--reset-look",
    ...outs.flatMap((o) => ["-o", o]),
    ...presets.flatMap((p) => ["--preset", p]),
    ...(config ? ["--config", JSON.stringify(config)] : []),
  ];
  if (!outs.some((o) => /\.(mp4|webm)$/.test(o))) args.push("--no-contact-sheet");
  const res = await cli_(args, join(take, "render.log"));
  if (res.code !== 0)
    throw new Error(
      `Rendering ${[...outs, ...presets.map((p) => p.slice(p.indexOf("=") + 1))].map((o) => basename(o)).join(", ")} failed:\n${errorText(res.stderr)}`,
    );
  const json = lastJson(res.stdout);
  for (const w of json?.warnings ?? []) if (!warnings.includes(w)) warnings.push(w);
  return json;
}

// ---------------------------------------------------------------------------

function writeSummary(results, seconds) {
  const failed = results.filter((r) => r.status === "failed");
  const changed = results.flatMap((r) => r.files.filter((f) => f.change !== "same"));
  const lines = [
    `## README media: ${failed.length ? `${failed.length} of ${results.length} takes failed` : `${results.length} takes recorded`}`,
    "",
    `${changed.length} of ${results.reduce((n, r) => n + r.files.length, 0)} files in ${rel(mediaDir)} changed, in ${Math.round(seconds)}s.`,
    "",
  ];
  for (const r of results) {
    lines.push(
      `### ${r.status === "failed" ? "✗" : "✓"} ${r.example}${r.status === "ok" ? ` (${r.seconds}s)` : ""}`,
      "",
    );
    if (r.error) {
      const step = r.failedStep ? `Step ${r.failedStep} failed` : "It failed";
      lines.push(
        `${step}${r.stepsSheet ? `; every step up to it is in \`${r.stepsSheet}\`` : ""}:`,
        "",
        "```",
        r.error.trim(),
        "```",
        "",
      );
    }
    if (r.note) lines.push(r.note, "");
    for (const f of r.files)
      lines.push(`- \`${f.file}\`: ${f.change}, ${(f.bytes / 1024 / 1024).toFixed(2)} MB`);
    if (r.files.length) lines.push("");
    if (r.warnings.length) lines.push("Warnings:", "", ...r.warnings.map((w) => `- ${w}`), "");
  }
  const md = lines.join("\n");
  writeFileSync(join(takesDir, "summary.md"), md);
  writeFileSync(
    join(takesDir, "summary.json"),
    JSON.stringify({ seconds: Math.round(seconds), failed: failed.length, results }, null, 2) +
      "\n",
  );
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + "\n");
  return md;
}

/**
 * Serve examples/demo-app on its port, which the examples' URLs name. A server already there is
 * used when it serves the same files, such as `python3 -m http.server` from the README.
 */
async function serveDemoApp() {
  const dir = join(root, "examples", "demo-app");
  const types = {
    ".html": "text/html",
    ".js": "text/javascript",
    ".css": "text/css",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".json": "application/json",
    ".woff2": "font/woff2",
  };
  const server = createServer((req, res) => {
    const path = decodeURIComponent(new URL(req.url ?? "/", "http://x").pathname);
    const file = resolve(dir, "." + (path.endsWith("/") ? path + "index.html" : path));
    if (!file.startsWith(dir + sep) || !existsSync(file))
      return void res.writeHead(404).end("Not found");
    res
      .writeHead(200, {
        "content-type": types[extname(file)] ?? "application/octet-stream",
        "cache-control": "no-store",
      })
      .end(readFileSync(file));
  });
  const listening = await new Promise((done) => {
    server.once("error", (e) => done(e));
    server.listen(PORT, () => done(true));
  });
  if (listening === true) {
    log(`Serving ${rel(dir)} on http://harbor.localhost:${PORT}/`);
    return server;
  }
  if (listening.code !== "EADDRINUSE")
    fail(`Could not serve the demo app on port ${PORT}: ${listening.message}`);
  for (const f of readdirSync(dir)) {
    const served = await fetch(`http://127.0.0.1:${PORT}/${f}`).then(
      (r) => (r.ok ? r.arrayBuffer() : undefined),
      () => undefined,
    );
    if (!served || !Buffer.from(served).equals(readFileSync(join(dir, f))))
      fail(
        `Port ${PORT} is taken by a server that does not serve this checkout's ${rel(dir)} (${f} differs). Stop it and run this again.`,
      );
  }
  log(`Using the server already on port ${PORT}: it serves the same ${rel(dir)}.`);
  return undefined;
}

/** Run screenplay's CLI, appending what it prints to `logFile`. */
function cli_(args, logFile, env = {}) {
  return run(process.execPath, [cli, ...args], { logFile, env, check: false });
}

function run(bin, args, { logFile, env = {}, check = true } = {}) {
  return new Promise((done, reject) => {
    const child = spawn(bin, args, {
      cwd: root,
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (code) => {
      if (logFile)
        appendFileSync(
          logFile,
          `$ ${basename(bin)} ${args.map((a) => (a.includes(" ") ? JSON.stringify(a) : a)).join(" ")}\n${stdout}${stderr}\n`,
        );
      if (check && code !== 0)
        reject(new Error(`${basename(bin)} exited ${code}:\n${stderr.trim()}`));
      else done({ code, stdout, stderr });
    });
  });
}

/** The JSON object a command printed last. */
function lastJson(stdout) {
  const at = stdout.lastIndexOf("\n{");
  try {
    return JSON.parse(at >= 0 ? stdout.slice(at + 1) : stdout);
  } catch {
    return undefined;
  }
}

/** What a failed command said, without the progress lines before it or the stack trace after. */
function errorText(stderr) {
  const lines = stderr.split("\n").filter((l) => !/^\s+at /.test(l));
  const progress =
    /^(Launching Chromium|Running scenario|Recording (start|stop)|Captured \d+ frames|Rendering|Encoded|Step sheet|Contact sheet|! )/;
  return lines
    .filter((l) => !progress.test(l))
    .join("\n")
    .trim();
}

/** A path as the summary shows it: from the checkout when it is inside it. */
function rel(p) {
  const r = relative(root, p);
  return r.startsWith("..") ? p : r || ".";
}

function log(s) {
  process.stderr.write(s + "\n");
}

function fail(message) {
  console.error(message);
  process.exit(2);
}
