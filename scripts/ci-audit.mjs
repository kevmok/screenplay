#!/usr/bin/env node
// Splits every job of the recent CI runs into the time it waited for a runner, the time it spent
// setting up, and the time it spent running checks, and prints a Markdown table for docs/ci.md:
// `node scripts/ci-audit.mjs [count]`. It reads the runs through the gh CLI, so gh must be signed in.
import { execFileSync } from "node:child_process";

const count = Number(process.argv[2] ?? 10);
const repo = gh(["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"]).trim();
const runs = JSON.parse(
  gh(["api", `repos/${repo}/actions/workflows/ci.yml/runs?per_page=${count}`]),
).workflow_runs;

// A step is setup when a job would run it before any check: the runner's own preparation, the
// checkout, the setup action and the cache restores. Post steps save caches and clean up.
const isSetup = (name) =>
  /^(Set up job|Run actions\/checkout|Run \.\/\.github\/actions\/setup|Restore |Pick )/.test(name);
const isPost = (name) => /^(Post |Complete job)/.test(name);
const seconds = (from, to) => (Date.parse(to) - Date.parse(from)) / 1000;
const format = (s) =>
  s >= 60
    ? `${Math.floor(s / 60)}m${String(Math.round(s % 60)).padStart(2, "0")}s`
    : `${Math.round(s)}s`;

console.log(
  "| run | commit | job | result | waiting | setup | running | post | job | run start to job end |",
);
console.log("|---|---|---|---|--:|--:|--:|--:|--:|--:|");
for (const run of runs) {
  const jobs = JSON.parse(
    gh(["api", `repos/${repo}/actions/runs/${run.id}/jobs?per_page=100`]),
  ).jobs;
  for (const job of jobs) {
    const head = `| ${run.id} | ${run.head_sha.slice(0, 7)} | ${job.name} | ${job.conclusion ?? job.status} |`;
    // A job cancelled before it got a runner has no steps to split.
    if (!job.started_at || !job.completed_at || job.steps.length === 0) {
      console.log(`${head} | | | | | |`);
      continue;
    }
    let setup = 0,
      running = 0,
      post = 0;
    for (const step of job.steps) {
      if (!step.started_at || !step.completed_at) continue;
      const took = seconds(step.started_at, step.completed_at);
      if (isPost(step.name)) post += took;
      else if (isSetup(step.name)) setup += took;
      else running += took;
    }
    const cells = [
      seconds(job.created_at, job.started_at),
      setup,
      running,
      post,
      seconds(job.started_at, job.completed_at),
      seconds(run.created_at, job.completed_at),
    ];
    console.log(`${head} ${cells.map(format).join(" | ")} |`);
  }
}

function gh(args) {
  return execFileSync("gh", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}
