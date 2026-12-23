#!/usr/bin/env node
// Stands in for blood-render's `screenplay-gpu` in test/blood-bridge.test.ts: it speaks the same
// protocol and writes a playable file of the plan's size, rate and length, in one flat colour.
// The output file's name picks how it goes wrong, so tests that run side by side don't share state.
import { spawnSync } from "node:child_process";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import ffmpeg from "ffmpeg-static";

const say = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);
const [command, planFile] = process.argv.slice(2);
if (command !== "render") {
  console.error(`unknown command ${command}`);
  process.exit(2);
}
const plan = JSON.parse(readFileSync(planFile, "utf8"));
const total = plan.frames.reduce((n, f) => n + f.repeat, 0);
const done = {
  event: "done",
  frames: total,
  drawn: plan.frames.length,
  decoded: new Set(plan.frames.map((f) => f.instruction.file)).size,
  wallMs: 412,
  decodeMs: 85,
  drawMs: 110,
  encodeMs: 217,
};

const mode = basename(plan.outputPath).split(".")[0];
if (mode === "refused") {
  say({ event: "error", code: "plan_invalid", message: "The render plan's frames is empty" });
  process.exitCode = 1;
} else if (mode === "crash") {
  console.error("blood trap: bounds_check");
  process.exitCode = 101;
} else if (mode === "garbage") {
  console.log("hello from a debug print");
} else if (mode === "short") {
  writeFileSync(plan.outputPath, "short");
  say({ ...done, frames: total - 1, bytes: 5 });
} else if (mode === "stale") {
  say({ ...done, bytes: 12345 });
} else if (mode !== "silent") {
  // What it was asked for, next to the take's frames, where a test can read it after the render.
  writeFileSync(
    join(dirname(plan.framesDir), `asked-${basename(plan.outputPath)}.json`),
    JSON.stringify({ planFile, plan }),
  );
  say({ event: "progress", frame: Math.floor(total / 2), total });
  const { width, height } = plan.setup;
  const source = `color=c=red:s=${width}x${height}:r=${plan.fps}`;
  const made = spawnSync(
    process.env.FFMPEG_PATH ?? ffmpeg,
    // prettier-ignore
    ["-loglevel", "error", "-y", "-f", "lavfi", "-i", source, "-frames:v", String(total), plan.outputPath],
    { stdio: ["ignore", "ignore", "inherit"] },
  );
  if (made.status !== 0) process.exit(1);
  say({ event: "progress", frame: total, total });
  say({ ...done, bytes: statSync(plan.outputPath).size });
}
