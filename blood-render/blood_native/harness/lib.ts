/**
 * What the spike harness drives: the helper over its protocol, the stand-in window, the
 * no-interruption monitor, the fixture app and Cua Driver. Every process started here is
 * remembered by pid and killed by pid at the end, and nothing else is.
 */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface, type Interface } from "node:readline";
import { fileURLToPath } from "node:url";

export const HARNESS = dirname(fileURLToPath(import.meta.url));
export const NATIVE = join(HARNESS, "..");
export const BLOOD_RENDER = join(NATIVE, "..");
export const REPO = join(BLOOD_RENDER, "..");
export const BUILD = join(HARNESS, "build");
export const HELPER_BIN = join(BLOOD_RENDER, "target", "screenplay-engine");
export const CUA_BIN = join(process.env.HOME ?? "", ".local", "bin", "cua-driver");

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Children this run started, so cleanup kills exactly them. */
const owned = new Set<ChildProcess>();
export function own(p: ChildProcess) {
  owned.add(p);
  p.once("exit", () => owned.delete(p));
  return p;
}
export function killOwned() {
  for (const p of owned) if (p.pid && p.exitCode === null) process.kill(p.pid, "SIGTERM");
}

class Lines {
  private queue: string[] = [];
  private waiters: ((l: string) => void)[] = [];
  readonly rl: Interface;
  constructor(stream: NodeJS.ReadableStream) {
    this.rl = createInterface({ input: stream });
    this.rl.on("line", (l) => {
      const w = this.waiters.shift();
      if (w) w(l);
      else this.queue.push(l);
    });
  }
  next(timeoutMs = 15_000): Promise<string> {
    const l = this.queue.shift();
    if (l !== undefined) return Promise.resolve(l);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`no line within ${timeoutMs} ms`)), timeoutMs);
      this.waiters.push((l) => {
        clearTimeout(t);
        resolve(l);
      });
    });
  }
}

export class HelperError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.code = code;
  }
}

/** screenplay-native, over JSON lines. */
export class Helper {
  private next = 1;
  private pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void }
  >();
  readonly events: unknown[] = [];
  readonly proc: ChildProcess;
  private constructor(proc: ChildProcess) {
    this.proc = proc;
    createInterface({ input: proc.stdout! }).on("line", (line) => {
      const msg = JSON.parse(line) as {
        id?: number;
        ok?: boolean;
        result?: unknown;
        error?: { code: string; message: string };
        event?: string;
      };
      if (msg.event) return void this.events.push(msg);
      const p = msg.id === undefined ? undefined : this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id!);
      if (msg.ok) p.resolve(msg.result);
      else p.reject(new HelperError(msg.error!.code, msg.error!.message));
    });
    proc.stderr!.on("data", (d) => process.stderr.write(`[helper] ${d}`));
  }
  static start(env: Record<string, string> = {}) {
    const proc = own(
      spawn(HELPER_BIN, ["native"], {
        env: { ...process.env, ...env },
        stdio: ["pipe", "pipe", "pipe"],
      }),
    );
    return new Helper(proc);
  }
  request<T = any>(cmd: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = this.next++;
    // The helper's windowId is an opaque string. The Swift tools and Cua Driver give and take the
    // window's number, so a number passed here is sent as its decimal string.
    const wire =
      typeof params.windowId === "number"
        ? { ...params, windowId: String(params.windowId) }
        : params;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.proc.stdin!.write(`${JSON.stringify({ id, cmd, ...wire })}\n`);
    });
  }
  async quit() {
    await this.request("quit").catch(() => {});
    this.proc.stdin!.end();
  }
}

/** The stand-in for the user's window. */
export class Standin {
  pid = 0;
  window = 0;
  private lines!: Lines;
  readonly proc: ChildProcess;
  private constructor(proc: ChildProcess) {
    this.proc = proc;
  }
  static async start() {
    const proc = own(spawn(join(BUILD, "standin"), [], { stdio: ["pipe", "pipe", "pipe"] }));
    const s = new Standin(proc);
    s.lines = new Lines(proc.stdout!);
    const hello = JSON.parse(await s.lines.next()) as { pid: number; window: number };
    s.pid = hello.pid;
    s.window = hello.window;
    return s;
  }
  private async send(line: string) {
    this.proc.stdin!.write(`${line}\n`);
    await this.lines.next();
  }
  cover(r: Rect) {
    return this.send(`cover ${r.x} ${r.y} ${r.width} ${r.height}`);
  }
  hide() {
    return this.send("hide");
  }
  quit() {
    this.proc.stdin!.write("quit\n");
  }
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface MonitorSummary {
  pointer: { samples: number; maxGapMs: number; moves: number };
  front: {
    samples: number;
    maxGapMs: number;
    start: number;
    changes: { t: number; pid: number }[];
    targetSamples: number;
    activations: { t: number; pid: number }[];
  };
  windows: {
    samples: number;
    maxGapMs: number;
    raisedSamples: number;
    popupSamples: number;
    changes: number;
  };
  focus: {
    samples: number;
    maxGapMs: number;
    targetSamples: number;
    targetFrontmostSamples: number;
    errors: Record<string, number>;
  };
  axEvents: { t: number; note: string; role: string }[];
  startedAt: number;
  t: number;
}

export interface MonitorRun {
  summary: MonitorSummary;
  rows: Record<string, any>[];
  file: string;
}

/** The no-interruption monitor, for one trial. */
export class Monitor {
  readonly proc: ChildProcess;
  readonly file: string;
  private constructor(proc: ChildProcess, file: string) {
    this.proc = proc;
    this.file = file;
  }
  /** `target` is a pid, or a bundle id for an app the trial launches. */
  static async start(file: string, target: number | string, standin: number) {
    const who = typeof target === "string" ? ["--bundle", target] : ["--target", String(target)];
    const proc = own(
      spawn(
        join(BUILD, "monitor"),
        ["--out", file, ...who, "--standin", String(standin), "--duration", "60"],
        {
          stdio: ["ignore", "pipe", "inherit"],
        },
      ),
    );
    const lines = new Lines(proc.stdout!);
    await lines.next();
    return new Monitor(proc, file);
  }
  async stop(): Promise<MonitorRun> {
    const done = new Promise((r) => this.proc.once("exit", r));
    this.proc.kill("SIGTERM");
    await done;
    const rows = readFileSync(this.file, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, any>);
    const summary = rows.find((r) => r.summary) as unknown as MonitorSummary;
    return { summary, rows, file: this.file };
  }
}

export interface Verdict {
  pass: boolean;
  /** A disturbance the target caused: the stop rule applies. */
  caused: string[];
  /** Something that happened during the trial but wasn't the target: the user, most likely. */
  ambient: string[];
  focusMs: number;
  monitor: {
    samples: Record<string, number>;
    maxGapMs: Record<string, number>;
    focusErrors: Record<string, number>;
  };
}

/**
 * Pass only with no pointer movement, no frontmost change to the target, the target never above
 * the stand-in, no window of the target's drawn on screen above its layer (a menu or popup), and
 * accessibility focus never on the target.
 */
export function judge(run: MonitorRun, target: number): Verdict {
  const s = run.summary;
  const caused: string[] = [];
  const ambient: string[] = [];
  if (s.front.targetSamples > 0 || s.front.activations.some((a) => a.pid === target))
    caused.push(`target frontmost (${s.front.targetSamples} samples)`);
  const otherFront = s.front.changes.filter((c) => c.pid !== target);
  if (otherFront.length)
    ambient.push(`frontmost changed to pid ${otherFront.map((c) => c.pid).join(", ")}`);
  if (s.windows.raisedSamples > 0)
    caused.push(`target window above the stand-in (${s.windows.raisedSamples} samples)`);
  if (s.windows.popupSamples > 0)
    caused.push(`target drew a menu or popup window on screen (${s.windows.popupSamples} samples)`);
  if (s.focus.targetSamples > 0)
    caused.push(`AX focused app was the target (${s.focus.targetSamples} samples)`);
  if (s.focus.targetFrontmostSamples > 0)
    caused.push(`target reported AXFrontmost (${s.focus.targetFrontmostSamples} samples)`);
  const activation = s.axEvents.filter((e) =>
    [
      "AXApplicationActivated",
      "AXFocusedWindowChanged",
      "AXMainWindowChanged",
      "AXMenuOpened",
    ].includes(e.note),
  );
  if (activation.length)
    caused.push(
      `target AX notifications: ${[...new Set(activation.map((e) => e.note))].join(", ")}`,
    );
  // The helper never posts pointer events, so a move is the user's; but a pass needs none.
  if (s.pointer.moves > 0) ambient.push(`pointer moved (${s.pointer.moves} samples): the user`);
  const focusRows = run.rows.filter((r) => r.ch === "focus");
  let focusMs = 0;
  for (let i = 0; i < focusRows.length; i++) {
    if (focusRows[i]!.pid !== target) continue;
    const end = focusRows[i + 1]?.t ?? s.t;
    focusMs += end - focusRows[i]!.t;
  }
  return {
    pass: caused.length === 0 && s.pointer.moves === 0,
    caused,
    ambient,
    focusMs: Math.round(focusMs * 10) / 10,
    monitor: {
      samples: {
        pointer: s.pointer.samples,
        front: s.front.samples,
        windows: s.windows.samples,
        focus: s.focus.samples,
      },
      maxGapMs: {
        pointer: s.pointer.maxGapMs,
        front: s.front.maxGapMs,
        windows: s.windows.maxGapMs,
        focus: s.focus.maxGapMs,
      },
      focusErrors: s.focus.errors,
    },
  };
}

/** The fixture app, launched straight from its binary below the stand-in's window. */
export async function launchFixture(opts: {
  frame: Rect;
  below: number;
  animate?: boolean;
  log: string;
}) {
  const bin = join(BUILD, "ScreenplayFixture.app", "Contents", "MacOS", "ScreenplayFixture");
  const f = opts.frame;
  const args = [
    "--frame",
    `${f.x},${f.y},${f.width},${f.height}`,
    "--below",
    String(opts.below),
    "--log",
    opts.log,
  ];
  if (opts.animate) args.push("--animate");
  const proc = own(spawn(bin, args, { stdio: ["ignore", "pipe", "inherit"] }));
  const lines = new Lines(proc.stdout!);
  const hello = JSON.parse(await lines.next()) as { pid: number; window: number };
  return { proc, ...hello };
}

export function axplace(pid: number, window: number, r: Partial<Rect> & { x: number; y: number }) {
  return new Promise<Record<string, number>>((resolve, reject) => {
    const args = [String(pid), String(window), String(r.x), String(r.y)];
    if (r.width && r.height) args.push(String(r.width), String(r.height));
    const p = spawn(join(BUILD, "axplace"), args, { stdio: ["ignore", "pipe", "inherit"] });
    let out = "";
    p.stdout!.on("data", (d) => (out += d));
    p.on("exit", () => {
      try {
        resolve(JSON.parse(out));
      } catch (e) {
        reject(e as Error);
      }
    });
  });
}

/** A Cua Driver daemon of our own, on its own socket: never the user's default one. */
export class CuaDaemon {
  readonly proc: ChildProcess;
  readonly socket: string;
  private constructor(proc: ChildProcess, socket: string) {
    this.proc = proc;
    this.socket = socket;
  }
  static async start(socket: string) {
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const proc = own(
      spawn(CUA_BIN, ["serve", "--socket", socket, "--no-automation-prompts", "--no-overlay"], {
        env,
        stdio: ["ignore", "ignore", "ignore"],
      }),
    );
    for (let i = 0; i < 50 && !existsSync(socket); i++) await sleep(100);
    return new CuaDaemon(proc, socket);
  }
  /**
   * `cua-driver serve` runs the daemon in a child process, which outlives a SIGTERM to the one we
   * spawned, so every process serving this run's own socket is stopped. It can take a few seconds
   * to shut down; one still up after 4 s is killed.
   */
  async stop() {
    const pids = new Set(servingOn(this.socket));
    if (this.proc.pid && this.proc.exitCode === null) pids.add(this.proc.pid);
    const signal = (pid: number, s: NodeJS.Signals | 0) => {
      try {
        process.kill(pid, s);
        return true;
      } catch {
        return false;
      }
    };
    for (const pid of pids) signal(pid, "SIGTERM");
    for (let i = 0; i < 40 && [...pids].some((pid) => signal(pid, 0)); i++) await sleep(100);
    for (const pid of pids) if (signal(pid, 0)) signal(pid, "SIGKILL");
  }
}

/** The pids of `cua-driver serve` processes on this socket. */
function servingOn(socket: string): number[] {
  try {
    const out = execFileSync("pgrep", ["-f", "--", `serve --socket ${socket}`], {
      encoding: "utf8",
    });
    return out.split("\n").filter(Boolean).map(Number);
  } catch {
    return []; // pgrep exits 1 when nothing matches
  }
}

/** Cua Driver's MCP tools, over stdio to `cua-driver mcp` against our daemon. */
export class Cua {
  private next = 1;
  private lines: Lines;
  readonly proc: ChildProcess;
  private constructor(proc: ChildProcess) {
    this.proc = proc;
    this.lines = new Lines(proc.stdout!);
  }
  static async start(socket: string) {
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const proc = own(
      spawn(CUA_BIN, ["mcp", "--socket", socket], { env, stdio: ["pipe", "pipe", "ignore"] }),
    );
    const c = new Cua(proc);
    await c.rpc("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "screenplay-native-spike", version: "0" },
    });
    proc.stdin!.write(
      `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
    );
    return c;
  }
  private async rpc(method: string, params: unknown): Promise<any> {
    const id = this.next++;
    this.proc.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    for (;;) {
      const m = JSON.parse(await this.lines.next(60_000)) as { id?: number };
      if (m.id === id) return m;
    }
  }
  /** A tool's structured result, with `isError` when Cua refused. */
  async call(name: string, args: Record<string, unknown>): Promise<any> {
    const r =
      (
        await this.rpc("tools/call", {
          name,
          arguments: { session: "screenplay-native-spike", ...args },
        })
      ).result ?? {};
    let out = r.structuredContent;
    if (!out)
      for (const c of r.content ?? [])
        if (c.type === "text") {
          try {
            out = JSON.parse(c.text);
          } catch {
            out = { text: c.text };
          }
          break;
        }
    return { ...out, isError: !!r.isError };
  }
  close() {
    this.proc.stdin!.end();
    if (this.proc.pid && this.proc.exitCode === null) process.kill(this.proc.pid, "SIGTERM");
  }
}

/** Cua's element token for the first element of a snapshot that matches. */
export async function cuaToken(
  cua: Cua,
  pid: number,
  windowId: number,
  match: (e: any) => boolean,
) {
  const s = await cua.call("get_window_state", {
    pid,
    window_id: windowId,
    tree_format: "elements",
    max_elements: 700,
    include_screenshot: false,
  });
  const e = (s.elements ?? []).find(match);
  return e?.element_token as string | undefined;
}
