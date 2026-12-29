import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { appendFileSync, readFileSync } from "node:fs";
import { once } from "node:events";

export const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export function client(exe, args = [], log) {
  const child = spawn(exe, args, { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  const pending = [];
  child.stderr.on("data", (data) => {
    if (log) appendFileSync(log, data);
  });
  createInterface({ input: child.stdout }).on("line", (line) => {
    if (log) appendFileSync(log, `${line}\n`);
    const waiter = pending.shift();
    if (!waiter) throw new Error(`Unsolicited helper output: ${line}`);
    clearTimeout(waiter.timer);
    try {
      waiter.resolve(JSON.parse(line));
    } catch (e) {
      waiter.reject(e);
    }
  });
  child.on("exit", (code) => {
    while (pending.length) {
      const p = pending.shift();
      clearTimeout(p.timer);
      p.reject(new Error(`Child exited ${code}`));
    }
  });
  return {
    child,
    request(data) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`Request timed out: ${JSON.stringify(data)}`));
        }, 15000);
        pending.push({ resolve, reject, timer });
        child.stdin.write(`${JSON.stringify(data)}\n`);
      });
    },
    async close(data) {
      if (child.exitCode !== null) return;
      await this.request(data);
      child.stdin.end();
      await Promise.race([once(child, "exit"), delay(3000)]);
      if (child.exitCode === null) child.kill(); // only this child PID
    },
  };
}
export function samples(path) {
  const lines = readFileSync(path, "utf8").trim().split(/\r?\n/);
  const keys = lines.shift().split(",");
  return lines
    .filter(Boolean)
    .map((line) => Object.fromEntries(line.split(",").map((v, i) => [keys[i], v])));
}
export function metrics(path, start, end) {
  const rows = samples(path).filter((r) => Number(r.ms) >= start && Number(r.ms) <= end);
  if (rows.length < 2) return { valid: false, count: rows.length };
  const b = rows[0];
  const changed = (field) => rows.some((r) => r[field] !== b[field]);
  const inputChanged = changed("last_input");
  const foregroundChanged = changed("foreground"),
    focusChanged = changed("focus") || changed("uia_focus");
  const pointerMoved = changed("x") || changed("y");
  const raised = rows.some((r) => r.targets_above_cover !== "");
  // With the cover gone from the window stack, the monitor can't see a raise. Older samples have
  // no cover_rank column.
  const coverMissing = rows.some((r) => r.cover !== "0" && r.cover_rank === "-1");
  const hz = ((rows.length - 1) * 1000) / (Number(rows.at(-1).ms) - Number(b.ms));
  return {
    valid: hz >= 145 && !coverMissing,
    count: rows.length,
    hz,
    maxGap: Math.max(...rows.slice(1).map((r, i) => Number(r.ms) - Number(rows[i].ms))),
    inputChanged,
    foregroundChanged,
    focusChanged,
    pointerMoved,
    raised,
    coverMissing,
    disturbance: raised || (!inputChanged && (foregroundChanged || focusChanged || pointerMoved)),
  };
}
