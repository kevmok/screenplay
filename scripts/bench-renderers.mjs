#!/usr/bin/env node
// Run bun run build first. Both node and bun use the same Node render workers.
//   node scripts/bench-renderers.mjs --keep --trials 5 --json /tmp/results.json
//   --work-dir DIR  takes and per-run outputs (default /tmp/screenplay-bench)
//   --only LIST     hero,spotlight,phone,secrets,stress-4k60
//   --engines LIST  skia-x264,blood-x264,blood-vt (default all available)
//   --trials N      rounds per workload (default 3), rotating the first engine
//   --keep          retain new takes and outputs. Existing takes are always reused.
//   --preview       also run screenplay-gpu preview --bench when available
// Drafts follow skia-x264 and blood-vt. GIFs follow the selected renderer families.
// All sizes and fidelity scores use the full Skia MP4 for that take as the reference.
import { execFile, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { arch, cpus, homedir, loadavg, platform, release, totalmem } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";

const script = fileURLToPath(import.meta.url);
const root = resolve(dirname(script), "..");
const node = process.versions.bun ? "node" : process.execPath;
const stress = "stress-4k60";
const workloads = ["hero", "spotlight", "phone", "secrets", stress];
const engineNames = ["skia-x264", "blood-x264", "blood-vt"];
const log = (msg) => console.error(msg);
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));

// Keep the examples' URL (including the port in the window bar) on screen. Only
// Chromium's connection is redirected to the ephemeral loopback port.
async function recordExamples(names, dir) {
  const assets = new Map([
    ["/", ["index.html", "text/html"]],
    ["/styles.css", ["styles.css", "text/css"]],
    ["/app.js", ["app.js", "text/javascript"]],
  ]);
  const server = createServer((req, res) => {
    const asset = assets.get(req.url);
    if (!asset) return res.writeHead(404).end();
    const [file, type] = asset;
    res
      .writeHead(200, { "content-type": type, "cache-control": "no-store" })
      .end(readFileSync(join(root, "examples/demo-app", file)));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const args = [
      `--host-resolver-rules=MAP harbor.localhost:4383 127.0.0.1:${server.address().port}`,
    ];
    for (const name of names) {
      log(`Recording ${name}`);
      const { stdout, stderr } = await promisify(execFile)(
        node,
        [
          "dist/cli.js",
          "record",
          `examples/${name}.ts`,
          "--no-render",
          "--no-session",
          "--config",
          JSON.stringify({ browser: { args } }),
          "-o",
          join(dir, name),
        ],
        { cwd: root },
      );
      writeFileSync(join(dir, name, "record.log"), stderr + stdout);
    }
  } finally {
    server.close();
  }
}

// A different progress indicator in each JPEG prevents repeat collapsing from
// turning this into a test of redisplaying a single decoded bitmap.
async function makeStress(dir) {
  log("Generating 180 4K JPEGs");
  const { createCanvas } = await import("@napi-rs/canvas");
  const { resolveConfig } = await import("../dist/config.js");
  const frameSize = { width: 3840, height: 2160 };
  const viewport = { width: 1920, height: 1080, deviceScaleFactor: 2 };
  const config = resolveConfig({
    name: stress,
    viewport,
    output: { ...frameSize, fps: 60, motionBlur: { enabled: true, samples: 16, shutter: 1 } },
    frame: { window: "macos", padding: 144, borderRadius: 36 },
    zoom: { auto: false },
  });
  const canvas = createCanvas(frameSize.width, frameSize.height);
  const ctx = canvas.getContext("2d");
  const gradient = ctx.createLinearGradient(0, 0, 3840, 2160);
  gradient.addColorStop(0, "#122241");
  gradient.addColorStop(1, "#58348c");
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, 3840, 2160);
  ctx.fillStyle = "#ffffff";
  ctx.font = "bold 80px Helvetica";
  ctx.fillText("Harbor    /    Deployments", 120, 154);
  ctx.font = "36px Menlo";
  for (let row = 0; row < 23; row++) {
    const y = 288 + 80 * row;
    ctx.fillStyle = "#ffffff38";
    ctx.fillRect(120, y + 24, 3600, 2);
    ctx.fillStyle = "#eef4ff";
    ctx.fillText(
      `#${9520 - row}     dashboard / preview-${row}     build ${row + 17}.3 MB`,
      120,
      y,
    );
    ctx.fillStyle = "#63ebcd";
    ctx.fillText("Passed", 3430, y);
    ctx.fillRect(2060, y - 24, 600 + ((row * 197) % 640), 16);
  }
  mkdirSync(join(dir, "frames"), { recursive: true });
  const frames = Array.from({ length: 180 }, (_, i) => {
    const file = `${i}.jpg`;
    ctx.fillStyle = "#122241";
    ctx.fillRect(2100, 80, 1620, 96);
    ctx.fillStyle = "#63ebcd";
    ctx.fillRect(2120, 112, (i + 1) * 7, 32);
    ctx.fillText(`${i + 1} / 180`, 3460, 140);
    writeFileSync(join(dir, "frames", file), canvas.toBuffer("image/jpeg", 92));
    return { t: (i * 1000) / 60, file };
  });
  // Reverse halfway between frames. Reversing on a frame would leave its
  // shutter endpoints coincident and the adaptive sampler would skip blur.
  const half = 500 / 60;
  const move = { source: "manual", easing: "linear" };
  const events = [
    { type: "recording", t: 0, state: "start" },
    {
      ...move,
      type: "zoom",
      t: 0,
      duration: 1000 - half,
      target: { cx: 1450, cy: 790, scale: 2.2 },
    },
    { ...move, type: "zoomOut", t: 1000 - half, duration: 1000 },
    {
      ...move,
      type: "zoom",
      t: 2000 - half,
      duration: 1000 - half,
      target: { cx: 440, cy: 240, scale: 2.2 },
    },
    { type: "recording", t: 3000, state: "stop" },
  ];
  writeFileSync(
    join(dir, "manifest.json"),
    JSON.stringify({
      version: 1,
      createdAt: new Date().toISOString(),
      config,
      viewport,
      frameSize,
      duration: 3000,
      frames,
      events,
    }),
  );
}

async function prepareTakes(names, work, run, keep) {
  const cache = join(work, "takes");
  const missing = names.filter((name) => !existsSync(join(cache, name, "manifest.json")));
  const examples = missing.filter((name) => name !== stress);
  const staging = join(run, "takes");
  mkdirSync(staging);
  if (examples.length) await recordExamples(examples, staging);
  if (missing.includes(stress)) await makeStress(join(staging, stress));
  if (keep) {
    mkdirSync(cache, { recursive: true });
    for (const name of missing) renameSync(join(staging, name), join(cache, name));
  }
  const takes = {};
  for (const name of names) {
    const reused = !missing.includes(name);
    const dir = join(keep || reused ? cache : staging, name);
    const manifest = readJson(join(dir, "manifest.json"));
    const { frames, frameSize, duration, config } = manifest;
    takes[name] = { dir, reused, sourceFrames: frames.length, frameSize, duration, config };
    if (name === stress) {
      const { planRender } = await import("../dist/compositor/render.js");
      const { instructions } = planRender(manifest, config);
      const full = instructions.filter((f) => f.blur?.length === 16).length;
      if (instructions.length !== 180 || full !== 180)
        throw new Error(`Expected 180 full-blur frames, got ${full}`);
      takes[name].fullBlurFrames = full;
    }
    log(`${name}: ${frames.length} sources, ${duration} ms${reused ? " (cached)" : ""}`);
  }
  return takes;
}

function command(bin, args, options) {
  const child = spawnSync(bin, args, { cwd: root, encoding: "utf8", ...options });
  if (child.error) throw child.error;
  if (child.status !== 0)
    throw new Error(`${bin} exited ${child.signal ?? child.status}\n${child.stderr.trim()}`);
  return child;
}

function probe(bin, ...args) {
  const { status, stdout } = spawnSync(bin, args, { cwd: root, encoding: "utf8" });
  return status === 0 ? stdout.trim().split("\n")[0] : null;
}

async function gpuBinary() {
  for (const mod of ["gpu-binary", "compositor/blood-bridge"]) {
    if (!existsSync(join(root, "dist", mod + ".js"))) continue;
    const { resolveGpuBinary } = await import(`../dist/${mod}.js`);
    const gpu = resolveGpuBinary?.();
    if (gpu?.path) return gpu.path;
  }
  const override = process.env.SCREENPLAY_GPU_BINARY;
  if (override) {
    if (!existsSync(override)) throw new Error(`Missing SCREENPLAY_GPU_BINARY: ${override}`);
    return resolve(override);
  }
  for (const target of ["release", "debug", ""]) {
    for (const name of ["screenplay-engine", "screenplay-gpu"]) {
      const file = join(root, "blood-render/target", target, name);
      if (existsSync(file)) return file;
    }
  }
  return probe("which", "screenplay-engine") || probe("which", "screenplay-gpu");
}

async function detectEngines(requested) {
  const { decodeUserConfigSync } = await import("../dist/schema/config.js");
  const gpu = await gpuBinary();
  const bridge = existsSync(join(root, "dist/compositor/blood-bridge.js"));
  // Older schemas silently discard unknown keys, so check the decoded value.
  let x264 = false;
  if (gpu && bridge && requested.includes("blood-x264")) {
    try {
      x264 = decodeUserConfigSync({ output: { encoder: "x264" } }).output?.encoder === "x264";
    } catch {
      // A strict schema may reject the key instead of dropping it.
    }
  }
  const engines = [];
  const skipped = [];
  for (const engine of requested) {
    if (engine !== "skia-x264" && (!gpu || !bridge))
      skipped.push({
        engine,
        reason: !gpu ? "screenplay-gpu not found" : "no Blood bridge in dist",
      });
    else if (engine === "blood-x264" && !x264)
      skipped.push({ engine, reason: "output.encoder unavailable in this build" });
    else engines.push(engine);
  }
  const gifski = probe(process.env.GIFSKI_PATH || "gifski", "--version");
  return { gpu, engines, skipped, gifski };
}

function casesFor(name, { engines, gifski }) {
  const cases = [{ format: "mp4", engines }];
  if (name === "hero" || name === stress)
    cases.push({ format: "draft", engines: engines.filter((e) => e !== "blood-x264") });
  if (name === "hero" || name === "spotlight") {
    const encoders = [];
    if (engines.includes("skia-x264")) encoders.push("skia-ffmpeg");
    if (engines.some((e) => e.startsWith("blood-"))) {
      encoders.push("blood-gif");
      if (gifski) encoders.push("blood-gifski");
    }
    cases.push({ format: "gif", engines: encoders });
  }
  return cases;
}

// Only the fresh child loads the renderer for a timed trial. No worker pools
// survive it. renderMs matches profile-render.mjs, wallMs includes Node startup.
async function renderChild({ recordingDir, outFile, format, engine }) {
  const { renderRecording } = await import("../dist/compositor/render.js");
  const { emptyStats } = await import("../dist/compositor/native-worker.js");
  const profile = emptyStats();
  const blood = engine.startsWith("blood-");
  let config;
  if (engine === "blood-x264") config = { output: { encoder: "x264" } };
  if (format === "gif") {
    const encoder = engine === "blood-gifski" ? "gifski" : "ffmpeg";
    // Keep every encoder at the same resolution and cadence, without size retries.
    config = { output: { maxBytes: false, gif: { encoder } } };
  }
  const start = performance.now();
  const result = await renderRecording({
    recordingDir,
    outFile,
    config,
    draft: format === "draft",
    resetLook: true,
    contactSheet: false,
    profile,
  });
  const renderMs = performance.now() - start;
  const { frames, renderer, outputs, warnings } = result;
  const { width, height, fps: outputFps, bytes } = outputs[0];
  if ((renderer === "blood") !== blood)
    throw new Error(`${engine} used the wrong renderer: ${renderer}`);
  if (!(frames > 0 && profile.drawn > 0 && bytes > 0 && statSync(outFile).size === bytes))
    throw new Error(`Incomplete render: ${outFile}`);
  // The Blood bridge exposes its encode time in the DrawStats pixels slot.
  if (blood) {
    profile.encodeMs ??= profile.pixelsMs;
    delete profile.pixelsMs;
  }
  console.log(
    JSON.stringify({
      renderer,
      renderMs,
      frames,
      width,
      height,
      outputFps,
      bytes,
      ...profile,
      warnings,
    }),
  );
}

function measure({ name, format, engine, trial, dir, run, gpu }) {
  const recordingDir = join(run, name);
  // Renders with config overrides can save a look. Only a private manifest
  // changes, and each trial starts from the same bytes.
  copyFileSync(join(dir, "manifest.json"), join(recordingDir, "manifest.json"));
  const outFile = join(
    run,
    `${name}-${format}-${engine}-${trial}.${format === "gif" ? "gif" : "mp4"}`,
  );
  const args = [script, "--child", JSON.stringify({ recordingDir, outFile, format, engine })];
  const env = {
    ...process.env,
    SCREENPLAY_RENDERER: engine.startsWith("blood-") ? "blood-only" : "skia",
  };
  if (gpu) env.SCREENPLAY_GPU_BINARY = gpu;
  log(`${name} ${format} ${engine} #${trial}`);
  const loadBefore = loadavg();
  const start = performance.now();
  const { stdout, stderr } = command("/usr/bin/time", ["-l", node, ...args], { env });
  const wallMs = performance.now() - start;
  const loadAfter = loadavg();
  // Darwin's wait4 high-water mark includes reaped descendants (ffmpeg or
  // screenplay-gpu). This is the largest single RSS, not a sum of separate peaks.
  const peakRssBytes = Number(/(\d+)\s+maximum resident set size/.exec(stderr)?.[1]);
  if (!(peakRssBytes > 0)) throw new Error(`Missing RSS from /usr/bin/time -l: ${stderr}`);
  const stats = JSON.parse(stdout);
  const fps = (stats.frames * 1000) / wallMs;
  log(`  ${stats.frames} frames in ${wallMs.toFixed(0)} ms, ${fps.toFixed(1)} fps`);
  return {
    name,
    format,
    engine,
    trial,
    outFile,
    ...stats,
    wallMs,
    fps,
    peakRssBytes,
    loadBefore,
    loadAfter,
  };
}

// Compare the decoded pictures at the test's timestamps. Expand any holds in a
// variable-rate GIF or VideoToolbox MP4 and scale the reference down for GIFs
// and drafts. SSIM passes its first input through unchanged, so PSNR can use
// the same decodes.
function fidelity(ffmpeg, test, ref) {
  const { width, height, outputFps, format, engine } = test;
  const time = "settb=AVTB,setpts=PTS-STARTPTS";
  const expand =
    format === "gif"
      ? `fps=${outputFps},scale=iw:ih:out_color_matrix=bt709:out_range=tv,`
      : engine === "blood-vt"
        ? `fps=${outputFps},`
        : "";
  const graph =
    `[0:v]${time},${expand}format=yuv420p[t];` +
    `[1:v]${time},scale=${width}:${height}:flags=lanczos,format=yuv420p,split[s][p];` +
    "[t][s]ssim=shortest=1[checked];[checked][p]psnr=shortest=1";
  const { stdout, stderr } = command(ffmpeg, [
    "-nostdin",
    "-hide_banner",
    "-nostats",
    "-xerror",
    "-progress",
    "pipe:1",
    "-i",
    test.outFile,
    "-i",
    ref.outFile,
    "-lavfi",
    graph,
    "-fps_mode",
    "passthrough",
    "-f",
    "null",
    "-",
  ]);
  const ssim = Number(/SSIM .*All:([\d.]+)/.exec(stderr)?.[1]);
  const average = /PSNR .*average:(inf|[\d.]+)/.exec(stderr)?.[1];
  const psnr = average === "inf" ? "inf" : Number(average);
  const comparedFrames = Number([...stdout.matchAll(/^frame=(\d+)/gm)].at(-1)?.[1]);
  if (!Number.isFinite(ssim) || !average || !(comparedFrames > 0))
    throw new Error(`Could not score ${test.outFile}: ${stderr.slice(-900)}`);
  if (comparedFrames !== test.frames)
    throw new Error(`Decoded ${comparedFrames} of ${test.frames} frames in ${test.outFile}`);
  if (test === ref && (ssim !== 1 || psnr !== "inf"))
    throw new Error(`Skia self-check failed: SSIM ${ssim}, PSNR ${psnr}`);
  return { ssim, psnr, comparedFrames, sizeRatio: test.bytes / ref.bytes, reference: ref.outFile };
}

function distribution(values) {
  const sorted = values.map((v) => (v === "inf" ? Infinity : v)).sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  const json = (n) => (n === Infinity ? "inf" : n);
  return { median: json(median), min: json(sorted[0]), max: json(sorted.at(-1)) };
}

function summarize(rows) {
  const groups = Object.groupBy(rows, (r) => [r.name, r.format, r.engine].join("/"));
  return Object.values(groups).map((group) => {
    const { name, format, engine } = group[0];
    const summary = { name, format, engine, trials: group.length };
    for (const key of [
      "frames",
      "wallMs",
      "renderMs",
      "fps",
      "decodeMs",
      "drawMs",
      "pixelsMs",
      "encodeMs",
      "drawn",
      "decoded",
      "peakRssBytes",
      "bytes",
      "sizeRatio",
      "ssim",
      "psnr",
      "comparedFrames",
    ]) {
      if (key in group[0]) summary[key] = distribution(group.map((r) => r[key]));
    }
    return summary;
  });
}

function printTable(summary) {
  const range = (s, digits = 0) => {
    const fmt = (v) => (v === "inf" ? v : v.toFixed(digits));
    return `${fmt(s.median)} [${fmt(s.min)}–${fmt(s.max)}]`;
  };
  console.table(
    summary.map((s) => ({
      take: s.name,
      format: s.format,
      engine: s.engine,
      n: s.trials,
      frames: s.frames.median,
      "wall ms": range(s.wallMs),
      fps: range(s.fps, 1),
      "RSS MiB": Math.round(s.peakRssBytes.median / 2 ** 20),
      bytes: s.bytes.median,
      ratio: s.sizeRatio.median.toFixed(3),
      SSIM: s.ssim.median,
      PSNR: s.psnr.median,
    })),
  );
}

function selection(value, allowed, flag) {
  const list = [...new Set(value.split(",").map((s) => s.trim()))];
  if (list.some((s) => !allowed.includes(s)))
    throw new Error(`--${flag} must be a comma-separated list from ${allowed.join(", ")}`);
  return list;
}

function preview(gpu) {
  const result = spawnSync(gpu, ["preview", "--bench"], {
    cwd: root,
    encoding: "utf8",
    timeout: 60000,
  });
  const metrics = [];
  for (const line of result.stdout?.split("\n") ?? []) {
    if (line.trim().startsWith("{")) {
      try {
        metrics.push(JSON.parse(line));
      } catch {
        /* Plain text remains in stdout. */
      }
    }
  }
  return {
    status: result.status,
    error: result.error?.message,
    metrics,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

function benchmark({ name, dir, run, trials, detected, ffmpeg, report }) {
  const input = join(run, name);
  mkdirSync(input);
  for (const file of ["frames", "layout.jsonl"])
    if (existsSync(join(dir, file))) symlinkSync(join(dir, file), join(input, file));

  const cases = casesFor(name, detected);
  const common = { name, dir, run, gpu: detected.gpu };
  // For a Blood-only selection, keep one Skia reference outside the results.
  const reference = detected.engines.includes("skia-x264")
    ? null
    : measure({ ...common, format: "mp4", engine: "skia-x264", trial: 0 });
  if (reference) report.references.push(reference);

  for (let trial = 1; trial <= trials; trial++) {
    const round = [];
    const failed = ({ format, engine }, error) => {
      log(`${name} ${format} ${engine} #${trial}: ${error.message}`);
      report.errors.push({ name, format, engine, trial, message: error.message });
    };
    for (const { format, engines } of cases) {
      for (let i = 0; i < engines.length; i++) {
        const engine = engines[(trial - 1 + i) % engines.length];
        try {
          round.push(measure({ ...common, format, engine, trial }));
        } catch (error) {
          failed({ format, engine }, error);
        }
      }
    }
    // Keep scoring outside the timed region and out of the engine rotation.
    const ref =
      reference ?? round.find((row) => row.format === "mp4" && row.engine === "skia-x264");
    for (const row of round) {
      try {
        if (!ref) throw new Error("Missing Skia MP4 reference");
        const scores = fidelity(ffmpeg, row, ref);
        report.results.push({ ...row, ...scores });
      } catch (error) {
        failed(row, error);
      }
    }
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      "work-dir": { type: "string", default: "/tmp/screenplay-bench" },
      trials: { type: "string", default: "3" },
      only: { type: "string", default: workloads.join(",") },
      engines: { type: "string", default: engineNames.join(",") },
      json: { type: "string" },
      keep: { type: "boolean", default: false },
      preview: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(
      readFileSync(script, "utf8")
        .split("\nimport ", 1)[0]
        .split("\n")
        .slice(1)
        .map((line) => line.slice(3))
        .join("\n"),
    );
    return;
  }
  const names = selection(values.only, workloads, "only");
  const requested = selection(values.engines, engineNames, "engines");
  const trials = Number(values.trials);
  if (!Number.isSafeInteger(trials) || trials < 1)
    throw new Error("--trials must be a positive integer");
  if (!existsSync(join(root, "dist/cli.js"))) throw new Error("Run bun run build first.");
  const detected = await detectEngines(requested);
  for (const skip of detected.skipped) log(`Skipping ${skip.engine}: ${skip.reason}`);
  if (!detected.engines.length) throw new Error("No requested engine is available.");
  const { resolveFfmpeg } = await import("../dist/ffmpeg.js");
  const ffmpeg = resolveFfmpeg();
  const work = resolve(values["work-dir"]);
  mkdirSync(work, { recursive: true });
  const run = mkdtempSync(join(work, "run-"));
  const cpu = cpus();
  const report = {
    started: new Date().toISOString(),
    machine: {
      model: cpu[0].model,
      cpuCount: cpu.length,
      ramGiB: totalmem() / 2 ** 30,
      platform: platform(),
      arch: arch(),
      release: release(),
      node: probe(node, "--version"),
      blood: probe("blood", "--version") ?? probe(join(homedir(), ".blood/bin/blood"), "--version"),
      gitSha: probe("git", "rev-parse", "HEAD"),
      ffmpeg: probe(ffmpeg, "-version"),
    },
    ...detected,
    run,
    trials,
    keep: values.keep,
    references: [],
    results: [],
    errors: [],
  };
  try {
    report.takes = await prepareTakes(names, work, run, values.keep);
    report.loadBefore = loadavg();
    for (const name of names) {
      try {
        benchmark({ name, dir: report.takes[name].dir, run, trials, detected, ffmpeg, report });
      } catch (error) {
        log(`${name}: ${error.message}`);
        report.errors.push({ name, message: error.message });
      }
    }
    report.loadAfter = loadavg();
    if (values.preview && detected.gpu) report.preview = preview(detected.gpu);
    report.summary = summarize(report.results);
    report.finished = new Date().toISOString();
    if (values.json) {
      const file = resolve(values.json);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify(report, null, 2) + "\n");
    }
    printTable(report.summary);
    if (report.errors.length) process.exitCode = 1;
  } finally {
    if (!values.keep) rmSync(run, { recursive: true, force: true });
  }
}

if (process.argv[2] === "--child") {
  await renderChild(JSON.parse(process.argv[3]));
} else {
  await main();
}
